#include "http_server.h"
#include "detector.h"
#include "privacy.h"

#include <httplib.h>
#include <json.hpp>

#include <atomic>
#include <functional>
#include <cstdlib>
#include <launch.h>
#include <netinet/in.h>
#include <unistd.h>
#include <mutex>
#include <optional>
#include <set>
#include <string>

namespace {
using json = nlohmann::json;
constexpr size_t body_limit = max_body_bytes;
constexpr size_t text_limit = 32000;
constexpr int server_port = 8787;

// Only the accept loop calls enqueue and on_idle. Don't unload while a
// request is queued or running, or while any session still owns mappings.
class IdlePool final : public httplib::TaskQueue {
    httplib::ThreadPool workers{4, 64};
    std::atomic<unsigned> pending{0};
    std::function<void(bool)> maintain;
public:
    explicit IdlePool(std::function<void(bool)> callback) : maintain(std::move(callback)) {}
    bool enqueue(std::function<void()> task) override {
        // Expire mappings even if incoming connections never finish parsing.
        maintain(false);
        ++pending;
        if (workers.enqueue([this, task = std::move(task)] {
            task();
            --pending;
        })) return true;
        --pending;
        return false;
    }
    void on_idle() override { maintain(pending == 0); }
    void shutdown() override { workers.shutdown(); }
};

class LocalServer final : public httplib::Server {
public:
    bool prepare(std::mutex &model_mutex) {
        const bool managed = std::getenv("NEURALYZER_LAUNCHD") != nullptr;
        set_idle_interval(30);
        new_task_queue = [this, managed, &model_mutex] {
            return new IdlePool([this, managed, &model_mutex](bool idle) {
                std::lock_guard<std::mutex> lock(model_mutex);
                // Server::stop calls shutdown, which would also disable launchd's
                // copy of the listening socket. Close only our descriptor.
                if (!expire_sessions() && managed && idle) close(svr_sock_.exchange(INVALID_SOCKET));
            });
        };
        if (!managed) return bind_to_port("127.0.0.1", server_port);

        int *fds = nullptr;
        size_t count = 0;
        if (launch_activate_socket("HTTP", &fds, &count) != 0) return false;
        int fd = count == 1 ? fds[0] : -1;
        if (count != 1) for (size_t i = 0; i < count; ++i) close(fds[i]);
        std::free(fds);
        if (fd < 0) return false;

        sockaddr_in addr{};
        socklen_t length = sizeof(addr);
        if (getsockname(fd, reinterpret_cast<sockaddr *>(&addr), &length) ||
            addr.sin_family != AF_INET || addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK) ||
            addr.sin_port != htons(server_port)) {
            close(fd);
            return false;
        }
        svr_sock_ = fd;
        return true;
    }
};

void fail(httplib::Response &res, int status = 400) {
    res.status = status;
    res.set_content("{\"error\":\"request failed\"}", "application/json");
}

void reply(httplib::Response &res, const json &value) {
    res.set_content(value.dump(), "application/json");
}

bool valid_text(const std::string &text) {
    size_t count = 0;
    for (unsigned char c : text) {
        if ((c & 0xc0) != 0x80 && ++count > text_limit) return false;
    }
    // nlohmann validates the UTF-8 when it parses JSON strings.
    return true;
}

std::optional<SessionId> session_header(const httplib::Request &req) {
    if (!req.has_header("X-Neuralyzer-Session")) return std::nullopt;
    return SessionId::parse(req.get_header_value("X-Neuralyzer-Session"));
}

bool valid_headers(const httplib::Request &req) {
    if (req.get_header_value_count("Host") != 1 || req.has_header("Origin") ||
        req.has_header("Content-Encoding") || req.has_header("Transfer-Encoding") ||
        req.has_header("Expect")) return false;
    const auto host = req.get_header_value("Host");
    const std::string port_suffix = ":" + std::to_string(server_port);
    if (host != "127.0.0.1" + port_suffix && host != "localhost" + port_suffix &&
        host != "127.0.0.1" && host != "localhost") return false;
    std::set<std::string> names;
    for (const auto &header : req.headers) {
        std::string name = header.first;
        for (char &c : name) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        if (!names.insert(name).second) return false;
        for (unsigned char c : header.second)
            if ((c < 32 && c != '\t') || c == 127) return false;
    }
    if (req.method == "POST") {
        if (req.get_header_value_count("Content-Length") != 1 ||
            req.get_header_value_count("Content-Type") != 1) return false;
        auto type = req.get_header_value("Content-Type");
        const auto semicolon = type.find(';');
        type = type.substr(0, semicolon);
        while (!type.empty() && (type.back() == ' ' || type.back() == '\t')) type.pop_back();
        for (char &c : type) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        if (type != "application/json") return false;
        const auto length = req.get_header_value("Content-Length");
        if (length.empty()) return false;
        size_t n = 0;
        for (char c : length) {
            if (c < '0' || c > '9' || n > body_limit / 10) return false;
            n = n * 10 + static_cast<size_t>(c - '0');
            if (n > body_limit) return false;
        }
    }
    return true;
}

std::optional<ChatInput> chat_text(const json &body) {
    if (body.contains("attachments")) return std::nullopt;
    if (!body.contains("model") || body["model"] != "neuralyzer" ||
        !body.contains("messages") || !body["messages"].is_array() ||
        body["messages"].empty() ||
        (body.contains("stream") && !body["stream"].is_boolean())) return std::nullopt;
    const bool stream = body.value("stream", false);
    const auto &last = body["messages"].back();
    if (!last.is_object() || !last.contains("role") || last["role"] != "user" ||
        !last.contains("content") || last.contains("attachments")) return std::nullopt;
    const auto &content = last["content"];
    std::string text;
    if (content.is_string()) text = content.get<std::string>();
    else if (content.is_array()) {
        bool first = true;
        for (const auto &part : content) {
            if (!part.is_object() || !part.contains("type") || part["type"] != "text" ||
                !part.contains("text") || !part["text"].is_string() ||
                part.contains("attachments") || part.contains("image_url") ||
                part.contains("file") || part.contains("input_audio")) return std::nullopt;
            if (!first) text += '\n';
            first = false;
            text += part["text"].get<std::string>();
        }
    } else return std::nullopt;
    return ChatInput{std::move(text), stream};
}

void chat_reply(httplib::Response &res, const std::string &text, bool stream) {
    json base = {{"id", "chatcmpl-neuralyzer"}, {"created", 0}, {"model", "neuralyzer"}};
    if (!stream) {
        base["object"] = "chat.completion";
        base["choices"] = json::array({{{"index", 0}, {"message", {{"role", "assistant"}, {"content", text}}}, {"finish_reason", "stop"}}});
        reply(res, base);
        return;
    }
    base["object"] = "chat.completion.chunk";
    base["choices"] = json::array({{{"index", 0}, {"delta", {{"role", "assistant"}, {"content", text}}}, {"finish_reason", nullptr}}});
    std::string output = "data: " + base.dump() + "\n\n";
    base["choices"] = json::array({{{"index", 0}, {"delta", json::object()}, {"finish_reason", "stop"}}});
    output += "data: " + base.dump() + "\n\ndata: [DONE]\n\n";
    res.set_content(output, "text/event-stream");
}
} // namespace

int validate_chat_request(const nlohmann::json &body, ChatInput &out) {
    auto chat = chat_text(body);
    if (!chat) return 400;
    if (!valid_text(chat->text)) return 413;
    out = std::move(*chat);
    return 0;
}

extern "C" int neuralyzer_http_serve(pf_ctx *model) {
    if (!model) return 1;
    try {
        LocalServer server;
        std::mutex model_mutex;
        server.set_default_headers({{"Cache-Control", "no-store"}});
        server.set_payload_max_length(body_limit);
        server.set_read_timeout(10, 0);
        server.set_write_timeout(10, 0);
        server.set_keep_alive_max_count(1);
        server.set_pre_routing_handler([](const httplib::Request &req, httplib::Response &res) {
            if (!valid_headers(req)) { fail(res); return httplib::Server::HandlerResponse::Handled; }
            return httplib::Server::HandlerResponse::Unhandled;
        });
        server.set_error_handler([](const httplib::Request &, httplib::Response &res) { fail(res, res.status); });
        server.set_exception_handler([](const httplib::Request &, httplib::Response &res, std::exception_ptr) { fail(res, 500); });
        server.Get("/health", [](const httplib::Request &, httplib::Response &res) { reply(res, {{"ready", true}}); });
        server.Get("/v1/models", [](const httplib::Request &, httplib::Response &res) {
            reply(res, {{"object", "list"}, {"data", json::array({{{"id", "neuralyzer"}, {"object", "model"}, {"created", 0}, {"owned_by", "local"}}})}});
        });
        auto detector = [model](const std::string &input) { return detect(model, input); };
        auto post = [](const auto &handle) {
            return [handle](const httplib::Request &req, httplib::Response &res) {
                try {
                    auto body = json::parse(req.body, [](int depth, json::parse_event_t, json &) {
                        if (depth > 64) throw std::invalid_argument("JSON too deep");
                        return true;
                    }, false);
                    if (!body.is_object()) { fail(res); return; }
                    const bool has_session = req.has_header("X-Neuralyzer-Session");
                    auto id = session_header(req);
                    if (has_session && !id) { fail(res, 404); return; }
                    handle(body, id, res);
                } catch (const SessionMissing &) { fail(res, 404); }
                  catch (const LimitExceeded &) { fail(res, 413); }
                  catch (const InvalidInput &) { fail(res, 400); }
                  catch (const std::invalid_argument &) { fail(res, 400); }
                  catch (...) { fail(res, 500); }
            };
        };
        auto text_field = [](const json &body, httplib::Response &res) -> std::optional<std::string> {
            if (body.size() != 1 || !body.contains("text") || !body["text"].is_string()) { fail(res); return std::nullopt; }
            std::string text = body["text"].get<std::string>();
            if (!valid_text(text)) { fail(res, 413); return std::nullopt; }
            return text;
        };
        server.Post("/sessions", post([&](const json &body, const std::optional<SessionId> &id, httplib::Response &res) {
            if (!body.empty() || id) { fail(res); return; }
            std::lock_guard<std::mutex> lock(model_mutex);
            reply(res, {{"session", create_session().str()}});
        }));
        server.Post("/scrub", post([&](const json &body, const std::optional<SessionId> &id, httplib::Response &res) {
            auto text = text_field(body, res);
            if (!text) return;
            std::string result;
            { std::lock_guard<std::mutex> lock(model_mutex); result = scrub_text(detector, *text, id); }
            reply(res, {{"text", result}});
        }));
        server.Post("/restore", post([&](const json &body, const std::optional<SessionId> &id, httplib::Response &res) {
            auto text = text_field(body, res);
            if (!text) return;
            if (!id) { fail(res, 404); return; }
            std::string result;
            { std::lock_guard<std::mutex> lock(model_mutex); result = restore_text(*text, *id); }
            reply(res, {{"text", result}});
        }));
        server.Post("/v1/chat/completions", post([&](const json &body, const std::optional<SessionId> &id, httplib::Response &res) {
            ChatInput chat;
            if (const int status = validate_chat_request(body, chat)) { fail(res, status); return; }
            std::string result;
            { std::lock_guard<std::mutex> lock(model_mutex); result = scrub_text(detector, chat.text, id); }
            chat_reply(res, result, chat.stream);
        }));
        server.Delete("/sessions", [&](const httplib::Request &req, httplib::Response &res) {
            auto id = session_header(req);
            if (!id) { fail(res, 404); return; }
            try {
                std::lock_guard<std::mutex> lock(model_mutex);
                drop_session(*id);
                res.status = 204;
            } catch (const SessionMissing &) { fail(res, 404); }
              catch (...) { fail(res, 500); }
        });
        return server.prepare(model_mutex) && server.listen_after_bind() ? 0 : 1;
    } catch (...) { return 1; }
}
