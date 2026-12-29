#include "http_server.h"
#include "privacy.h"

#include <httplib.h>
#include <json.hpp>

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>

namespace {
using json = nlohmann::json;
constexpr size_t body_limit = 400000;
constexpr size_t text_limit = 32000;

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

bool valid_session(const std::string &id) {
    if (id.size() != 64) return false;
    for (char c : id)
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    return true;
}

std::optional<std::string> session_header(const httplib::Request &req) {
    if (!req.has_header("X-Neuralyzer-Session")) return std::nullopt;
    return req.get_header_value("X-Neuralyzer-Session");
}

bool valid_headers(const httplib::Request &req) {
    if (req.get_header_value_count("Host") != 1 || req.has_header("Origin") ||
        req.has_header("Content-Encoding") || req.has_header("Transfer-Encoding") ||
        req.has_header("Expect")) return false;
    const auto host = req.get_header_value("Host");
    if (host != "127.0.0.1:8787" && host != "localhost:8787" &&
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

bool chat_text(const json &body, std::string &text, bool &stream) {
    if (body.contains("attachments")) return false;
    if (!body.contains("model") || body["model"] != "neuralyzer" ||
        !body.contains("messages") || !body["messages"].is_array() ||
        body["messages"].empty() ||
        (body.contains("stream") && !body["stream"].is_boolean())) return false;
    stream = body.value("stream", false);
    const auto &last = body["messages"].back();
    if (!last.is_object() || !last.contains("role") || last["role"] != "user" ||
        !last.contains("content") || last.contains("attachments")) return false;
    const auto &content = last["content"];
    if (content.is_string()) text = content.get<std::string>();
    else if (content.is_array()) {
        bool first = true;
        for (const auto &part : content) {
            if (!part.is_object() || !part.contains("type") || part["type"] != "text" ||
                !part.contains("text") || !part["text"].is_string() ||
                part.contains("attachments") || part.contains("image_url") ||
                part.contains("file") || part.contains("input_audio")) return false;
            if (!first) text += '\n';
            first = false;
            text += part["text"].get<std::string>();
        }
    } else return false;
    return valid_text(text);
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
}

extern "C" int neuralyzer_http_serve(pf_ctx *model) {
    if (!model) return 1;
    try {
        httplib::Server server;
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
        auto post = [&](const httplib::Request &req, httplib::Response &res) {
            try {
                auto body = json::parse(req.body, [](int depth, json::parse_event_t, json &) {
                    if (depth > 64) throw std::invalid_argument("JSON too deep");
                    return true;
                }, false);
                if (!body.is_object()) { fail(res); return; }
                auto id = session_header(req);
                if (id && !valid_session(*id)) { fail(res, 404); return; }
                if (req.path == "/sessions") {
                    if (!body.empty() || id) { fail(res); return; }
                    std::lock_guard<std::mutex> lock(model_mutex);
                    reply(res, {{"session", create_session()}});
                    return;
                }
                std::string text;
                bool stream = false;
                if (req.path == "/v1/chat/completions") {
                    if (!chat_text(body, text, stream)) { fail(res); return; }
                } else {
                    if (body.size() != 1 || !body.contains("text") || !body["text"].is_string()) { fail(res); return; }
                    text = body["text"].get<std::string>();
                    if (!valid_text(text)) { fail(res, 413); return; }
                }
                if (req.path == "/restore" && !id) { fail(res, 404); return; }
                std::string result;
                {
                    std::lock_guard<std::mutex> lock(model_mutex);
                    expire_sessions();
                    result = req.path == "/restore" ? restore_text(text, *id) : scrub_text(model, text, id);
                }
                if (req.path == "/v1/chat/completions") chat_reply(res, result, stream);
                else reply(res, {{"text", result}});
            } catch (const SessionMissing &) { fail(res, 404); }
              catch (const LimitExceeded &) { fail(res, 413); }
              catch (const std::invalid_argument &) { fail(res, 400); }
              catch (...) { fail(res, 500); }
        };
        server.Post("/sessions", post);
        server.Post("/scrub", post);
        server.Post("/restore", post);
        server.Post("/v1/chat/completions", post);
        server.Delete("/sessions", [&](const httplib::Request &req, httplib::Response &res) {
            auto id = session_header(req);
            if (!id || !valid_session(*id)) { fail(res, 404); return; }
            try {
                std::lock_guard<std::mutex> lock(model_mutex);
                expire_sessions();
                drop_session(*id);
                res.status = 204;
            } catch (const SessionMissing &) { fail(res, 404); }
              catch (...) { fail(res, 500); }
        });
        if (!server.bind_to_port("127.0.0.1", 8787)) return 1;
        std::mutex timer_mutex;
        std::condition_variable timer_cv;
        bool stopped = false;
        std::thread timer([&] {
            std::unique_lock<std::mutex> lock(timer_mutex);
            while (!timer_cv.wait_for(lock, std::chrono::minutes(1), [&] { return stopped; })) {
                std::lock_guard<std::mutex> model_lock(model_mutex);
                try { expire_sessions(); } catch (...) { /* Retry on the next tick. */ }
            }
        });
        bool ok = false;
        try { ok = server.listen_after_bind(); } catch (...) { }
        { std::lock_guard<std::mutex> lock(timer_mutex); stopped = true; }
        timer_cv.notify_one();
        timer.join();
        return ok ? 0 : 1;
    } catch (...) { return 1; }
}
