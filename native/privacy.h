#pragma once

#include <chrono>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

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

std::string create_session(std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
void drop_session(const std::string& id);
std::string scrub_text(const Detector& detector, const std::string& text, const std::optional<std::string>& id);
std::string restore_text(const std::string& text, const std::string& id,
                         std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
// Returns whether any live session still needs its mapping table.
bool expire_sessions(std::chrono::steady_clock::time_point now = std::chrono::steady_clock::now());
