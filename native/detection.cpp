#include "detection.h"
#include "detector.h"
#include "privacy.h"

#include "pf.h"
#include <gguf.h>

#include <algorithm>
#include <cmath>

#include <cstring>
#include <memory>
#include <stdexcept>
#include <string_view>
#include <variant>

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

// A labeled number: "account 123…", "acct #: 55-1029…", "my account is 000…".
void account(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (!boundary(s, i)) return;
    size_t p = i;
    for (auto key : {std::string_view("account"), std::string_view("acct"), std::string_view("routing"),
                     std::string_view("checking"), std::string_view("savings")}) {
        if (starts(s, i, key)) { p += key.size(); break; }
    }
    if (p == i || (p < s.size() && word(s[p]))) return;
    for (int fillers = 0; fillers < 4; ++fillers) {
        size_t q = p;
        skip_space(s, q);
        size_t before = q;
        for (auto filler : {std::string_view("number"), std::string_view("num"), std::string_view("no"),
                            std::string_view("is")}) {
            if (starts(s, q, filler) && (q + filler.size() == s.size() || !word(s[q + filler.size()]))) {
                q += filler.size();
                break;
            }
        }
        if (q < s.size() && std::strchr(".:#=", s[q])) ++q;
        if (q == before) break;
        p = q;
    }
    skip_space(s, p);
    size_t start = p, digits = 0;
    if (p == s.size() || !digit(s[p])) return;
    while (p < s.size() && p - start < 40 && (digit(s[p]) || s[p] == ' ' || s[p] == '-')) digits += digit(s[p++]);
    while (p > start && !digit(s[p - 1])) --p;
    if (digits >= 5 && (p == s.size() || (!word(s[p]) && s[p] != '-'))) spans.push_back({start, p, "ACCOUNT"});
}

// IBAN with or without four-character groups; the mod-97 check keeps codes and hashes out.
void iban(const std::string& s, size_t i, std::vector<Span>& spans) {
    auto upper = [](char c) { return c >= 'A' && c <= 'Z'; };
    if (!boundary(s, i) || s.size() - i < 15 || !upper(s[i]) || !upper(s[i + 1]) || !digit(s[i + 2]) || !digit(s[i + 3])) return;
    std::string compact;
    size_t p = i, end = i;
    while (p < s.size() && compact.size() < 34) {
        if (upper(s[p]) || digit(s[p])) { compact += s[p++]; end = p; }
        else if (s[p] == ' ' && p + 1 < s.size() && (upper(s[p + 1]) || digit(s[p + 1])) && (compact.size() % 4 == 0)) ++p;
        else break;
    }
    if (compact.size() < 15 || (end < s.size() && word(s[end]))) return;
    int remainder = 0;
    std::string rotated = compact.substr(4) + compact.substr(0, 4);
    for (char c : rotated) {
        int value = digit(c) ? c - '0' : c - 'A' + 10;
        remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
    }
    if (remainder == 1) spans.push_back({i, end, "ACCOUNT"});
}

std::optional<size_t> credentials(const std::string& s, size_t i, std::vector<Span>& spans) {
    if (!boundary(s, i)) return std::nullopt;
    size_t p = i;
    for (auto prefix : {std::string_view("api"), std::string_view("access"), std::string_view("secret")}) {
        if (!starts(s, i, prefix)) continue;
        p = i + prefix.size();
        if (p < s.size() && (s[p] == '_' || s[p] == '-' || s[p] == ' ')) ++p;
        std::string_view suffix = prefix == "access" ? "token" : "key";
        if (!starts(s, p, suffix)) return std::nullopt;
        p += suffix.size();
        break;
    }
    if (p == i) {
        if (!starts(s, i, "password")) return std::nullopt;
        p += 8;
    }
    if (p < s.size() && (s[p] == '\'' || s[p] == '"')) ++p;
    skip_space(s, p);
    if (p == s.size() || (s[p] != ':' && s[p] != '=')) return std::nullopt;
    ++p; skip_space(s, p);
    if (p == s.size()) return std::nullopt;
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
    return p;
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

bool name_start(const std::string& s, size_t p) { return p < s.size() && s[p] >= 'A' && s[p] <= 'Z'; }

// Words after a name that start with a capital letter but rarely belong to it.
bool name_stop(std::string_view w) {
    static constexpr std::string_view stops[] = {
        "And", "Or", "But", "The", "To", "On", "At", "In", "For", "With", "From", "Of", "By", "Is", "Was",
        "Will", "Has", "Had", "Said", "I", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
        "Sunday", "January", "February", "March", "April", "May", "June", "July", "August", "September",
        "October", "November", "December", "Today", "Tomorrow", "Yesterday"};
    for (auto stop : stops) if (w == stop) return true;
    return false;
}

size_t name_end(const std::string& s, size_t p) {
    while (p < s.size() && (word(s[p]) || ((s[p] == '-' || s[p] == '\'') && p + 1 < s.size() && alpha(s[p + 1])))) ++p;
    return p;
}
}

std::vector<Span> pattern_spans(const std::string& text) {
    std::vector<Span> spans;
    emails(text, spans);
    size_t credential_end = 0;
    for (size_t i = 0; i < text.size(); ++i) {
        account(text, i, spans);
        iban(text, i, spans);
        if (i >= credential_end) {
            if (auto end = credentials(text, i, spans)) credential_end = *end;
        }
        prefixed_credential(text, i, spans);
        phone(text, i, spans);
        numbers(text, i, spans);
    }
    return spans;
}

std::vector<Span> model_spans(const pf::ner::label_table& table, const std::vector<float>& emit,
                              const int32_t* offsets, size_t tokens, const std::string& text) {
    const int classes = static_cast<int>(table.labels.size());
    std::vector<Span> spans;
    struct Unscored {};
    struct Weak { double score; };
    struct Covered {};
    using TokenState = std::variant<Unscored, Weak, Covered>;
    std::vector<TokenState> state(tokens, Unscored{});
    auto add_label = [&](size_t first, size_t last, std::string label_name) {
        size_t start = static_cast<size_t>(offsets[2 * first]), end = static_cast<size_t>(offsets[2 * last + 1]);
        if (start >= end || end > text.size()) throw std::runtime_error("invalid model span");
        // o200k folds the leading space into the token.
        while (start < end && static_cast<unsigned char>(text[start]) <= ' ') ++start;
        while (end > start && static_cast<unsigned char>(text[end - 1]) <= ' ') --end;
        if (start < end) spans.push_back({start, end, std::move(label_name)});
        for (size_t t = first; t <= last; ++t) state[t] = Covered{};
    };
    auto add = [&](size_t first, size_t last, int category) {
        add_label(first, last, label(table.category_name(category).c_str()));
    };
    auto path = pf::ner::bioes_viterbi(table, emit, static_cast<int>(tokens), classes);
    for (const auto& span : pf::ner::assemble_spans(table, path, emit, classes))
        add(static_cast<size_t>(span.tok_begin), static_cast<size_t>(span.tok_end), span.cat);

    // A lone term (a model ID, a JSON key) gives the model no context, and its
    // leanings there are noise. Keep only its best path.
    size_t words = 0;
    for (size_t i = 0; i < text.size(); ++i) words += !space(text[i]) && (i == 0 || space(text[i - 1]));
    if (words < 2) return spans;

    // The best path drops tokens the model only leans towards, such as a surname
    // after "and". Recover tokens whose name or entity probability is high enough.
    std::vector<double> mass(table.categories.size());
    for (size_t t = 0; t < tokens; ++t) {
        if (!std::holds_alternative<Unscored>(state[t])) continue;
        std::fill(mass.begin(), mass.end(), 0.0);
        double other = 0.0;
        for (int c = 0; c < classes; ++c) {
            double p = std::exp(emit[t * classes + c]);
            int category = table.labels[c].cat;
            if (category < 0) other += p;
            else mass[category] += p;
        }
        int best = -1, name = -1;
        double person = 0.0;
        for (size_t c = 0; c < mass.size(); ++c) {
            int category = static_cast<int>(c);
            if (label(table.category_name(c).c_str()) == "PERSON") {
                person += mass[c];
                if (name < 0 || mass[c] > mass[name]) name = category;
            }
            if (best < 0 || mass[c] > mass[best]) best = category;
        }
        if (person >= 0.3) add(t, t, name);
        else if (best >= 0 && 1.0 - other >= 0.5) add(t, t, best);
        else state[t] = Weak{1.0 - other};
    }

    // Bare names have no context ("Priya Raman"): the model may only lean
    // towards one word. Join a weak capitalized word to a detected capitalized neighbor.
    auto word_start = [&](size_t p) { while (p > 0 && word(text[p - 1])) --p; return p; };
    auto word_stop = [&](size_t p) { while (p < text.size() && word(text[p])) ++p; return p; };
    const std::vector<Span> found = spans;
    for (size_t t = 0; t < tokens; ++t) {
        const auto* candidate = std::get_if<Weak>(&state[t]);
        if (!candidate || candidate->score < 0.35) continue;
        const int32_t raw_start = offsets[2 * t], raw_end = offsets[2 * t + 1];
        if (raw_start < 0 || raw_end <= raw_start || static_cast<size_t>(raw_end) > text.size())
            throw std::runtime_error("invalid model span");
        size_t first = word_start(static_cast<size_t>(raw_end) - 1);
        size_t last = word_stop(first);
        if (!name_start(text, first)) continue;
        for (const auto& span : found) {
            size_t start = word_start(span.start), end = word_stop(span.end);
            bool next = (end + 1 == first && text[end] == ' ') || (last + 1 == start && text[last] == ' ');
            if (next && name_start(text, start)) { add_label(t, t, span.label); break; }
        }
    }
    return spans;
}

std::vector<Span> refine_spans(const std::string& text, std::vector<Span> spans) {
    // A token can cover part of a word ("pr" + "iya"). Mask the whole word.
    for (auto& span : spans) {
        while (span.start > 0 && word(text[span.start - 1]) && word(text[span.start])) --span.start;
        while (span.end < text.size() && word(text[span.end]) && word(text[span.end - 1])) ++span.end;
    }
    // A surname the model calls an ordinary word ("John Example") follows a name.
    for (size_t i = 0, n = spans.size(); i < n; ++i) {
        if (spans[i].label != "PERSON") continue;
        size_t end = spans[i].end;
        for (int extra = 0; extra < 2 && end + 1 < text.size() && text[end] == ' ' && name_start(text, end + 1); ++extra) {
            size_t next = name_end(text, end + 1);
            if (next - end - 1 < 2 || name_stop(std::string_view(text).substr(end + 1, next - end - 1))) break;
            end = next;
        }
        spans[i].end = end;
    }
    std::stable_sort(spans.begin(), spans.end(), [](const Span& a, const Span& b) {
        return a.start != b.start ? a.start < b.start : a.end > b.end;
    });
    // One alias for a full name: merge people separated only by spaces.
    std::vector<Span> merged;
    for (auto& span : spans) {
        if (!merged.empty() && merged.back().label == "PERSON" && span.label == "PERSON" &&
            (span.start <= merged.back().end ||
             (span.start == merged.back().end + 1 && text[merged.back().end] == ' '))) {
            merged.back().end = std::max(merged.back().end, span.end);
        } else merged.push_back(std::move(span));
    }
    return merged;
}

namespace {
pf::ner::label_table table;
}

extern "C" int detection_load_labels(const char* path) {
    gguf_init_params params{true, nullptr};
    gguf_context* file = gguf_init_from_file(path, params);
    if (!file) return 1;
    int64_t key = gguf_find_key(file, "openai-privacy-filter.classifier.output_labels");
    std::vector<std::string> labels;
    if (key >= 0 && gguf_get_arr_type(file, key) == GGUF_TYPE_STRING)
        for (size_t i = 0; i < gguf_get_arr_n(file, key); ++i) labels.emplace_back(gguf_get_arr_str(file, key, i));
    gguf_free(file);
    if (labels.empty()) return 1;
    table = pf::ner::build_label_table(labels);
    return 0;
}

std::vector<Span> detect(pf_ctx* ctx, const std::string& text) {
    std::vector<Span> spans = pattern_spans(text);
    int32_t *ids = nullptr, *offsets = nullptr;
    float* logits = nullptr;
    size_t tokens = 0;
    auto cleanup = [&] { pf_buf_free(ids); pf_buf_free(offsets); pf_buf_free(logits); };
    if (pf_tokenize(ctx, text.data(), text.size(), &ids, &offsets, &tokens) != 0) {
        cleanup();
        throw std::runtime_error("tokenization failed");
    }
    const size_t classes = table.labels.size();
    if (tokens) {
        if (!classes || pf_logits(ctx, ids, tokens, &logits) != 0) {
            cleanup();
            throw std::runtime_error("classification failed");
        }
        // Same per-row log-softmax as the engine's own decoder.
        std::vector<float> emit(tokens * classes);
        for (size_t t = 0; t < tokens; ++t) {
            const float* row = logits + t * classes;
            float top = *std::max_element(row, row + classes);
            double sum = 0.0;
            for (size_t c = 0; c < classes; ++c) sum += std::exp(double(row[c] - top));
            double log_sum = std::log(sum);
            for (size_t c = 0; c < classes; ++c) emit[t * classes + c] = float(double(row[c] - top) - log_sum);
        }
        try {
            auto found = model_spans(table, emit, offsets, tokens, text);
            spans.insert(spans.end(), found.begin(), found.end());
        } catch (...) { cleanup(); throw; }
    }
    cleanup();
    return refine_spans(text, std::move(spans));
}
