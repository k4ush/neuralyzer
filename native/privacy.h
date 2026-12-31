#pragma once

#include <chrono>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

class SessionId {
    std::string value_;
    explicit SessionId(std::string value) : value_(std::move(value)) {}
public:
    static std::optional<SessionId> parse(std::string_view raw) {
        if (raw.size() != 64) return std::nullopt;
        for (char c : raw)
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return std::nullopt;
        return SessionId(std::string(raw));
    }
    const std::string& str() const noexcept { return value_; }
    bool operator==(const SessionId& other) const noexcept { return value_ == other.value_; }
    bool operator!=(const SessionId& other) const noexcept { return value_ != other.value_; }
};

namespace std {
template <> struct hash<SessionId> {
    size_t operator()(const SessionId& id) const noexcept {
        return hash<string>{}(id.str());
    }
};
}

inline constexpr size_t max_body_bytes = 400000;

struct Span {
    size_t start, end;
    std::string label;
};

struct SessionMissing : std::exception {};
struct LimitExceeded : std::exception {};
struct InvalidInput : std::invalid_argument {
    using std::invalid_argument::invalid_argument;
};

using Detector = std::function<std::vector<Span>(const std::string&)>;

SessionId create_session(std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
void drop_session(const SessionId& id);
std::string scrub_text(const Detector& detector, const std::string& text, const std::optional<SessionId>& id);
std::string restore_text(const std::string& text, const SessionId& id,
                         std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
// Returns whether any live session still needs its mapping table.
bool expire_sessions(std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
