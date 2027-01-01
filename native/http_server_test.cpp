// Synthetic checks for HTTP request validation. No socket is bound.
#include "http_server.h"

#include <cassert>
#include <iostream>
#include <string>

using json = nlohmann::json;

namespace {
std::string repeat(const std::string &piece, size_t count) {
    std::string out;
    out.reserve(piece.size() * count);
    for (size_t i = 0; i < count; ++i) out += piece;
    return out;
}

json chat_body(const json &content, const json &extra = json::object()) {
    json body = {{"model", "neuralyzer"}, {"messages", json::array({{{"role", "user"}, {"content", content}}})}};
    for (auto it = extra.begin(); it != extra.end(); ++it) body[it.key()] = it.value();
    return body;
}
} // namespace

int main() {
    // Valid string and array payloads, including the exact 32,000 code-point limit.
    {
        ChatInput out;
        assert(validate_chat_request(chat_body("hello"), out) == 0);
        assert(out.text == "hello" && !out.stream);
    }
    {
        ChatInput out;
        assert(validate_chat_request(chat_body("hello", {{"stream", true}}), out) == 0);
        assert(out.text == "hello" && out.stream);
    }
    {
        ChatInput out;
        const std::string exact = repeat("a", 32000);
        assert(validate_chat_request(chat_body(exact), out) == 0);
        assert(out.text == exact);
    }
    {
        ChatInput out;
        const std::string exact_emoji = repeat("\xf0\x9f\x98\x80", 32000);
        assert(validate_chat_request(chat_body(exact_emoji), out) == 0);
        assert(out.text == exact_emoji);
    }
    {
        ChatInput out;
        // Two text parts joined with '\n': 20000 + 1 + 11999 = 32000 code points.
        json parts = json::array({
            {{"type", "text"}, {"text", repeat("a", 20000)}},
            {{"type", "text"}, {"text", repeat("b", 11999)}},
        });
        assert(validate_chat_request(chat_body(parts), out) == 0);
        assert(out.text.size() == 32000);
    }

    // Oversized text (string, UTF-8 multi-byte, and joined text parts) returns 413.
    {
        ChatInput out;
        assert(validate_chat_request(chat_body(repeat("a", 32001)), out) == 413);
        assert(validate_chat_request(chat_body(repeat("\xf0\x9f\x98\x80", 32001)), out) == 413);
        json parts = json::array({
            {{"type", "text"}, {"text", repeat("a", 20000)}},
            {{"type", "text"}, {"text", repeat("b", 12000)}},
        });
        assert(validate_chat_request(chat_body(parts), out) == 413);
    }

    // Malformed payloads still return 400, even when an earlier part exceeds 32,000 code points.
    {
        ChatInput out;
        assert(validate_chat_request(chat_body("hi", {{"model", "other"}}), out) == 400);
        assert(validate_chat_request(chat_body("hi", {{"stream", "yes"}}), out) == 400);
        assert(validate_chat_request(chat_body("hi", {{"attachments", json::array()}}), out) == 400);
        assert(validate_chat_request({{"model", "neuralyzer"}, {"messages", json::array()}}, out) == 400);
        assert(validate_chat_request(
            {{"model", "neuralyzer"}, {"messages", json::array({{{"role", "assistant"}, {"content", "hi"}}})}},
            out) == 400);
        assert(validate_chat_request(chat_body(42), out) == 400);
        json bad_part_after_long = json::array({
            {{"type", "text"}, {"text", repeat("a", 32001)}},
            {{"type", "image_url"}, {"image_url", "https://example.com/a.png"}},
        });
        assert(validate_chat_request(chat_body(bad_part_after_long), out) == 400);
    }

    std::cout << "http server tests passed\n";
}
