#include "privacy.h"

#include <cstring>
#include <memory>
#include <stdexcept>
#include <string_view>

namespace {
bool digit(char c) { return c >= '0' && c <= '9'; }
bool alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
bool word(char c) { return alpha(c) || digit(c) || c == '_' || static_cast<unsigned char>(c) >= 128; }
bool space(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
bool local(char c) { return alpha(c) || digit(c) || (c && std::strchr(".!#$%&'*+/=?^_`{|}~-", c)); }
bool domain(char c) { return alpha(c) || digit(c) || c == '-'; }
char lower(char c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; }

bool starts(const std::string& s, size_t p, std::string_view key) {
    if (key.size() > s.size() - p) return false;
    for (size_t i = 0; i < key.size(); ++i) if (lower(s[p + i]) != key[i]) return false;
    return true;
}
void skip_space(const std::string& s, size_t& p) {
    while (p < s.size() && space(s[p])) ++p;
}
bool boundary(const std::string& s, size_t p) { return p == 0 || !word(s[p - 1]); }

std::string label(const char* raw) {
    if (!raw || !*raw) throw std::runtime_error("model returned an empty label");
    std::string result(raw);
    for (char& c : result) if (c >= 'a' && c <= 'z') c -= 'a' - 'A';
    if (result == "FIRST_NAME" || result == "LAST_NAME" || result == "NAME") return "PERSON";
    if (result == "EMAIL_ADDRESS") return "EMAIL";
    if (result == "ACCOUNT_NUMBER" || result == "ROUTING_NUMBER") return "ACCOUNT";
    return result;
}

void emails(const std::string& s, std::vector<Span>& spans) {
    for (size_t i = 0; i < s.size();) {
        if (!local(s[i])) { ++i; continue; }
        size_t start = i;
        while (i < s.size() && local(s[i])) ++i;
        if (!boundary(s, start) || (start && std::strchr(".+-", s[start - 1])) || i == s.size() || s[i] != '@') continue;
        size_t p = i + 1, segment = p;
        while (p < s.size() && domain(s[p])) ++p;
        bool dot = false;
        while (p > segment && p + 1 < s.size() && s[p] == '.' && domain(s[p + 1])) {
            dot = true;
            segment = ++p;
            while (p < s.size() && domain(s[p])) ++p;
        }
        if (dot) spans.push_back({start, p, "EMAIL"});
        i = p;
    }
}

void account(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (!boundary(s, i) || (!starts(s, i, "account") && !starts(s, i, "routing"))) return;
    size_t p = i + 7, before = p;
    skip_space(s, p);
    if (p > before && starts(s, p, "number")) p += 6;
    else if (p > before && starts(s, p, "no")) { p += 2; if (p < s.size() && s[p] == '.') ++p; }
    skip_space(s, p);
    if (p < s.size() && (s[p] == ':' || s[p] == '#' || s[p] == '=')) {
        ++p;
        skip_space(s, p);
    } else if (p == before) return;
    size_t start = p;
    if (p == s.size() || !digit(s[p])) return;
    while (p < s.size() && p - start < 30 && (digit(s[p]) || s[p] == ' ' || s[p] == '-')) ++p;
    while (p > start && !digit(s[p - 1])) --p;
    if (p - start >= 5 && (p == s.size() || (!word(s[p]) && s[p] != '-'))) spans.push_back({start, p, "ACCOUNT"});
}

void credentials(const std::string& s, size_t i, std::vector<Span>& spans, size_t& covered) {
    if (!boundary(s, i)) return;
    size_t p = i;
    for (auto prefix : {std::string_view("api"), std::string_view("access"), std::string_view("secret")}) {
        if (!starts(s, i, prefix)) continue;
        p = i + prefix.size();
        if (p < s.size() && (s[p] == '_' || s[p] == '-' || s[p] == ' ')) ++p;
        std::string_view suffix = prefix == "access" ? "token" : "key";
        if (!starts(s, p, suffix)) return;
        p += suffix.size();
        break;
    }
    if (p == i) {
        if (!starts(s, i, "password")) return;
        p += 8;
    }
    if (p < s.size() && (s[p] == '\'' || s[p] == '"')) ++p;
    skip_space(s, p);
    if (p == s.size() || (s[p] != ':' && s[p] != '=')) return;
    ++p; skip_space(s, p);
    if (p == s.size()) return;
    size_t start = p;
    if (s[p] == '\'' || s[p] == '"') {
        char quote = s[p++];
        while (p < s.size() && s[p] != quote) {
            if (s[p] == '\\' && p + 1 < s.size()) ++p;
            ++p;
        }
        if (p < s.size()) ++p;
    } else while (p < s.size() && !space(s[p])) ++p;
    spans.push_back({start, p, "CREDENTIAL"});
    covered = p;
}

void prefixed_credential(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (i && (word(s[i - 1]) || s[i - 1] == '-')) return;
    size_t p = i;
    for (auto prefix : {std::string_view("sk-"), std::string_view("pk-"), std::string_view("ghp_"), std::string_view("github_pat_")}) {
        if (s.compare(i, prefix.size(), prefix) == 0) { p += prefix.size(); break; }
    }
    if (p == i) return;
    size_t start = p;
    while (p < s.size() && (alpha(s[p]) || digit(s[p]) || s[p] == '_' || s[p] == '-')) ++p;
    if (p - start >= 16 && (p == s.size() || (!word(s[p]) && s[p] != '-'))) spans.push_back({i, p, "CREDENTIAL"});
}

void numbers(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (!digit(s[i]) || !boundary(s, i)) return;
    size_t n = s.size();
    if (n - i >= 11 && digit(s[i+1]) && digit(s[i+2]) && s[i+3] == '-' && digit(s[i+4]) && digit(s[i+5]) && s[i+6] == '-' && digit(s[i+7]) && digit(s[i+8]) && digit(s[i+9]) && digit(s[i+10]) && (i+11 == n || !word(s[i+11])))
        spans.push_back({i, i+11, "SSN"});
    size_t p = i, end = i, count = 0;
    while (p < n && digit(s[p]) && count < 19) {
        ++count; end = ++p;
        if (p + 1 < n && (s[p] == ' ' || s[p] == '-') && digit(s[p+1])) ++p;
    }
    if (count < 13 || (p < n && digit(s[p])) || (end < n && word(s[end]))) return;
    int sum = 0; bool alternate = false;
    for (size_t j = end; j > i;) {
        char c = s[--j]; if (!digit(c)) continue;
        int d = c - '0'; if (alternate && (d *= 2) > 9) d -= 9;
        sum += d; alternate = !alternate;
    }
    if (sum % 10 == 0) spans.push_back({i, end, "CARD"});
}

void phone(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (!boundary(s, i)) return;
    size_t p = i, n = s.size();
    if (p + 1 < n && s[p] == '+' && s[p+1] == '1') {
        p += 2; if (p < n && (s[p] == ' ' || s[p] == '.' || s[p] == '-')) ++p;
    }
    bool paren = p < n && s[p] == '(';
    if (paren) ++p;
    if (n - p < 3 || s[p] < '2' || s[p] > '9' || !digit(s[p+1]) || !digit(s[p+2])) return;
    p += 3;
    if (paren) {
        if (p == n || s[p++] != ')') return;
        if (p < n && (s[p] == ' ' || s[p] == '.' || s[p] == '-')) ++p;
    } else {
        if (p == n || (s[p] != ' ' && s[p] != '.' && s[p] != '-')) return;
        ++p;
    }
    if (n - p < 8 || s[p] < '2' || s[p] > '9' || !digit(s[p+1]) || !digit(s[p+2]) || (s[p+3] != ' ' && s[p+3] != '.' && s[p+3] != '-') || !digit(s[p+4]) || !digit(s[p+5]) || !digit(s[p+6]) || !digit(s[p+7])) return;
    p += 8;
    if (p == n || !word(s[p])) spans.push_back({i, p, "PHONE"});
}
}

std::vector<Span> detect(pf_ctx* ctx, const std::string& text) {
    pf_entity* entities = nullptr;
    size_t count = 0;
    int result = pf_classify(ctx, text.data(), text.size(), 0.0f, &entities, &count);
    auto cleanup = [&count](pf_entity* p) { pf_entities_free(p, count); };
    std::unique_ptr<pf_entity, decltype(cleanup)> owned(entities, cleanup);
    if (result != 0 || (count && !entities)) throw std::runtime_error("classification failed");
    std::vector<Span> spans;
    emails(text, spans);
    size_t credential_end = 0;
    for (size_t i = 0; i < text.size(); ++i) {
        account(text, i, spans);
        if (i >= credential_end) credentials(text, i, spans, credential_end);
        prefixed_credential(text, i, spans);
        phone(text, i, spans);
        numbers(text, i, spans);
    }
    for (size_t i = 0; i < count; ++i) {
        const auto& e = entities[i];
        if (e.start < 0 || e.end <= e.start || static_cast<size_t>(e.end) > text.size()) throw std::runtime_error("invalid model span");
        spans.push_back({static_cast<size_t>(e.start), static_cast<size_t>(e.end), label(e.label)});
    }
    return spans;
}
