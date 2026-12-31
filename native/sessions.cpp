#include "privacy.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <map>
#include <stdexcept>
#include <unordered_map>

namespace {
using Clock = std::chrono::steady_clock;
constexpr size_t max_sessions = 128;
constexpr size_t max_entries = 4096;
constexpr size_t max_value_bytes = 1024 * 1024;
constexpr auto idle_limit = std::chrono::minutes(30);

struct AliasEntry {
    std::string alias;
    std::string label;
};

struct Session {
    Clock::time_point touched;
    std::unordered_map<std::string, AliasEntry> values;
    std::unordered_map<std::string, std::string> aliases;
    std::map<std::string, size_t> counters;
    size_t value_bytes = 0;
};
std::unordered_map<SessionId, Session> sessions;

Session &find_session(const SessionId &id, Clock::time_point now = Clock::now()) {
    expire_sessions(now);
    auto it = sessions.find(id);
    if (it == sessions.end()) throw SessionMissing();
    it->second.touched = now;
    return it->second;
}

bool upper(char c) { return c >= 'A' && c <= 'Z'; }
bool digit(char c) { return c >= '0' && c <= '9'; }
bool alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
bool word(char c) { return alpha(c) || digit(c) || c == '_' || static_cast<unsigned char>(c) >= 128; }

// Only canonical aliases can ever be generated. Reject them in scrub input:
// otherwise a literal can become indistinguishable from a replacement later.
size_t alias_end(const std::string &text, size_t start) {
    if (text[start] != '[') return start;
    size_t i = start + 1;
    if (i == text.size() || !upper(text[i])) return start;
    while (i < text.size() && (upper(text[i]) || text[i] == '_')) ++i;
    if (i == start + 1 || text[i - 1] != '_') return start;
    size_t digits = i;
    while (i < text.size() && digit(text[i])) ++i;
    if (i == digits || text[digits] == '0' || i == text.size() || text[i] != ']') return start;
    return i + 1;
}

std::string normalized_label(const std::string &label) {
    std::string result;
    for (unsigned char c : label) {
        if (c >= 'a' && c <= 'z') c -= 'a' - 'A';
        if ((c >= 'A' && c <= 'Z') || c == '_') result += char(c);
        else result += '_';
        if (result.size() == 32) break;
    }
    if (result.empty() || !upper(result[0])) result = "ENTITY";
    return result;
}

bool boundary(const std::string &text, size_t offset) {
    return offset == text.size() || (static_cast<unsigned char>(text[offset]) & 0xc0) != 0x80;
}

std::string replace(Session &session, const std::string &text, std::vector<Span> spans) {
    for (size_t i = 0; i < text.size(); ++i)
        if (text[i] == '[' && alias_end(text, i) != i)
            throw InvalidInput("literal alias in scrub input");
    for (const auto &span : spans) {
        if (span.start >= span.end || span.end > text.size() ||
            !boundary(text, span.start) || !boundary(text, span.end))
            throw std::runtime_error("invalid detection span");
    }
    std::stable_sort(spans.begin(), spans.end(), [](const Span &a, const Span &b) {
        if (a.start != b.start) return a.start < b.start;
        return a.end > b.end;
    });
    std::vector<Span> merged;
    for (const auto &span : spans) {
        if (!merged.empty() && span.start < merged.back().end)
            merged.back().end = std::max(merged.back().end, span.end);
        else merged.push_back(span);
    }
    std::string output;
    size_t pos = 0;
    for (const auto &span : merged) {
        output.append(text, pos, span.start - pos);
        std::string value = text.substr(span.start, span.end - span.start);
        auto it = session.values.find(value);
        if (it == session.values.end()) {
            if (session.values.size() >= max_entries || value.size() > max_value_bytes - session.value_bytes)
                throw LimitExceeded();
            std::string label = normalized_label(span.label);
            std::string alias = "[" + label + "_" + std::to_string(++session.counters[label]) + "]";
            session.value_bytes += value.size();
            session.aliases.emplace(alias, value);
            it = session.values.emplace(std::move(value), AliasEntry{std::move(alias), std::move(label)}).first;
        }
        output += it->second.alias;
        pos = span.end;
    }
    output.append(text, pos, std::string::npos);
    return output;
}
}

bool expire_sessions(Clock::time_point now) {
    for (auto it = sessions.begin(); it != sessions.end();) {
        if (now - it->second.touched >= idle_limit) it = sessions.erase(it);
        else ++it;
    }
    return !sessions.empty();
}

SessionId create_session(Clock::time_point now) {
    expire_sessions(now);
    if (sessions.size() >= max_sessions) throw LimitExceeded();
    static constexpr char hex[] = "0123456789abcdef";
    for (;;) {
        unsigned char bytes[32];
        arc4random_buf(bytes, sizeof(bytes));
        std::string raw;
        raw.reserve(64);
        for (unsigned char byte : bytes) { raw += hex[byte >> 4]; raw += hex[byte & 15]; }
        SessionId id = SessionId::parse(raw).value();
        if (sessions.emplace(id, Session{now}).second) return id;
    }
}

void drop_session(const SessionId &id) {
    expire_sessions();
    if (!sessions.erase(id)) throw SessionMissing();
}

std::string scrub_text(const Detector &detector, const std::string &text, const std::optional<SessionId> &id) {
    if (!id) expire_sessions();
    Session ephemeral;
    Session *session = id ? &find_session(*id) : &ephemeral;
    auto spans = detector(text);
    // Restored assistant text can appear in a later request without the original
    // context (e.g. an account number without its label). Re-mask known values.
    for (const auto &[value, entry] : session->values) {
        size_t offset = 0;
        while ((offset = text.find(value, offset)) != std::string::npos) {
            size_t end = offset + value.size();
            bool left = !word(value.front()) || offset == 0 || !word(text[offset - 1]);
            bool right = !word(value.back()) || end == text.size() || !word(text[end]);
            if (!left || !right) { ++offset; continue; }
            if (spans.size() >= 64000) throw LimitExceeded();
            spans.push_back({offset, end, entry.label});
            offset = end;
        }
    }
    // Failed detection, limit or collision must not leave partial mappings behind.
    Session updated = *session;
    std::string result = replace(updated, text, std::move(spans));
    *session = std::move(updated);
    return result;
}

std::string restore_text(const std::string &text, const SessionId &id, Clock::time_point now) {
    const Session &session = find_session(id, now);
    std::string result;
    for (size_t i = 0; i < text.size();) {
        size_t end = text[i] == '[' ? alias_end(text, i) : i;
        if (end != i) {
            auto it = session.aliases.find(text.substr(i, end - i));
            if (it != session.aliases.end()) {
                if (result.size() + it->second.size() > max_body_bytes) throw LimitExceeded();
                result += it->second;
            }
            else result.append(text, i, end - i);
            i = end;
        } else result += text[i++];
    }
    return result;
}
