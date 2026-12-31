// Synthetic checks for detection rules and decoding. No model file is loaded.
#include "detection.h"

#include <cassert>
#include <cmath>
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
std::vector<std::string> masked(const std::string& text, const std::vector<Span>& spans) {
    std::vector<std::string> values;
    for (const auto& span : spans) values.push_back(span.label + ":" + text.substr(span.start, span.end - span.start));
    return values;
}

std::vector<std::string> patterns(const std::string& text) { return masked(text, pattern_spans(text)); }

std::vector<std::string> refined(const std::string& text, std::vector<Span> spans) {
    return masked(text, refine_spans(text, std::move(spans)));
}

const std::vector<std::string> labels{
    "O", "B-first_name", "I-first_name", "E-first_name", "S-first_name",
    "B-last_name", "I-last_name", "E-last_name", "S-last_name", "S-date", "S-company_name"};

// One row per token: probabilities by label name; the rest of the mass goes to O.
std::vector<float> emissions(const std::vector<std::map<std::string, double>>& rows) {
    std::vector<float> emit;
    for (const auto& row : rows) {
        double other = 1.0;
        for (const auto& [name, p] : row) other -= p;
        for (const auto& name : labels) {
            double p = name == "O" ? other : (row.count(name) ? row.at(name) : 1e-6);
            emit.push_back(static_cast<float>(std::log(p)));
        }
    }
    return emit;
}
}

int main() {
    using V = std::vector<std::string>;
    // Labeled bank numbers, including the earlier misses.
    assert(patterns("bank account 123456789012") == V{"ACCOUNT:123456789012"});
    assert(patterns("my account is 000123456789") == V{"ACCOUNT:000123456789"});
    assert(patterns("acct 4410093827") == V{"ACCOUNT:4410093827"});
    assert(patterns("account #: 55-1029-3847") == V{"ACCOUNT:55-1029-3847"});
    assert(patterns("Checking 220011993344 at Example Credit Union") == V{"ACCOUNT:220011993344"});
    assert(patterns("Account number 3029 4410 9918") == V{"ACCOUNT:3029 4410 9918"});
    assert(patterns("Wire to GB82WEST12345698765432") == V{"ACCOUNT:GB82WEST12345698765432"});
    assert(patterns("IBAN GB82 WEST 1234 5698 7654 32 today") == V{"ACCOUNT:GB82 WEST 1234 5698 7654 32"});
    // Unlabeled or short numbers, failed checksums and ordinary words stay.
    assert(patterns("account for 3 users").empty());
    assert(patterns("Order 3 apples and 12 eggs").empty());
    assert(patterns("savings of 12%").empty());
    assert(patterns("GB00WEST12345698765432").empty());
    assert(patterns("accountant 123456").empty());
    // Credentials match and skip past the value so nested keys are not re-matched.
    assert(patterns("api_key=\"sk_test_123\"") == V{"CREDENTIAL:\"sk_test_123\""});
    assert(patterns("password=\"api_key: inner\"") == V{"CREDENTIAL:\"api_key: inner\""});
    assert(patterns("secret-key='s3cr3t'") == V{"CREDENTIAL:'s3cr3t'"});
    assert(patterns("access token: \"a\\\"b\"") == V{"CREDENTIAL:\"a\\\"b\""});
    assert(patterns("password=hunter2 ok") == V{"CREDENTIAL:hunter2"});
    assert(patterns("api_key= ").empty());
    assert(patterns("password is secret").empty());
    assert(patterns("api_token=abc").empty());
    // Emails require a local part and a dotted domain.
    assert(patterns("Contact a.b+1@sub.example.com today") == V{"EMAIL:a.b+1@sub.example.com"});
    assert(patterns("not@nodot").empty());
    assert(patterns("@example.com").empty());
    // Prefixed tokens require at least 16 token characters and a clean left boundary.
    assert(patterns("sk-1234567890abcdef") == V{"CREDENTIAL:sk-1234567890abcdef"});
    assert(patterns("pk-1234567890abcdef") == V{"CREDENTIAL:pk-1234567890abcdef"});
    assert(patterns("ghp_1234567890abcdef") == V{"CREDENTIAL:ghp_1234567890abcdef"});
    assert(patterns("github_pat_1234567890abcdef") == V{"CREDENTIAL:github_pat_1234567890abcdef"});
    assert(patterns("sk-1234567890abcde").empty());
    assert(patterns("xsk-1234567890abcdef").empty());
    assert(patterns("foo-sk-1234567890abcdef").empty());
    // SSN and Luhn-checked payment card numbers.
    assert(patterns("SSN 123-45-6789.") == V{"SSN:123-45-6789"});
    assert(patterns("123-45-67890").empty());
    assert(patterns("123-45-6789a").empty());
    assert(patterns("card 4111 1111 1111 1111 ok") == V{"CARD:4111 1111 1111 1111"});
    assert(patterns("card 4111 1111 1111 1112 ok").empty());
    assert(patterns("411111111111").empty());
    // US phone formats reject invalid area codes, exchanges, and trailing word characters.
    assert(patterns("(555) 867-5309") == V{"PHONE:(555) 867-5309"});
    assert(patterns("+1 555-867-5309") == (V{"PHONE:+1 555-867-5309", "PHONE:555-867-5309"}));
    assert(patterns("+1-(555) 867-5309") == (V{"PHONE:+1-(555) 867-5309", "PHONE:(555) 867-5309"}));
    assert(patterns("555-867-5309") == V{"PHONE:555-867-5309"});
    assert(patterns("555 867 5309") == V{"PHONE:555 867 5309"});
    assert(patterns("555.867.5309") == V{"PHONE:555.867.5309"});
    assert(patterns("(155) 867-5309").empty());
    assert(patterns("055-867-5309").empty());
    assert(patterns("555-167-5309").empty());
    assert(patterns("555-867-5309x").empty());

    // The best path drops a surname the model only leans towards (45%).
    const std::string text = "Ask Priya and Raman";
    const int32_t offsets[] = {0, 3, 3, 9, 9, 13, 13, 19};
    auto table = pf::ner::build_label_table(labels);
    auto emit = emissions({{}, {{"S-first_name", 0.99}}, {}, {{"S-last_name", 0.45}}});
    assert(masked(text, model_spans(table, emit, offsets, 4, text)) == (V{"PERSON:Priya", "PERSON:Raman"}));
    // Weak or non-name leanings stay unmasked.
    emit = emissions({{}, {{"S-first_name", 0.99}}, {}, {{"S-last_name", 0.2}, {"S-date", 0.2}}});
    assert(masked(text, model_spans(table, emit, offsets, 4, text)) == V{"PERSON:Priya"});
    // Combined non-O non-PERSON probability >= 0.5 recovers the strongest category; < 0.5 does not.
    emit = emissions({{}, {}, {}, {{"S-company_name", 0.30}, {"S-date", 0.25}}});
    assert(masked(text, model_spans(table, emit, offsets, 4, text)) == V{"COMPANY_NAME:Raman"});
    emit = emissions({{}, {}, {}, {{"S-company_name", 0.25}, {"S-date", 0.20}}});
    assert(model_spans(table, emit, offsets, 4, text).empty());
    // add_label() rejects out-of-bounds token offsets on Viterbi spans.
    {
        const std::string span_text = "hi Priya";
        const auto span_emit = emissions({{}, {{"S-first_name", 0.99}}});
        const int32_t bad_span_offsets[][4] = {
            {0, 2, 5, 5},
            {0, 2, 6, 4},
            {0, 2, 3, 99},
        };
        for (const auto& bad_offsets : bad_span_offsets) {
            bool threw = false;
            try {
                (void)model_spans(table, span_emit, bad_offsets, 2, span_text);
            } catch (const std::runtime_error& err) {
                threw = std::string(err.what()) == "invalid model span";
            }
            assert(threw);
        }
    }

    // A bare name: the model only leans weakly (43%) towards the first word.
    const std::string bare = "Priya Raman";
    const int32_t bare_offsets[] = {0, 3, 3, 5, 5, 11};
    emit = emissions({{{"S-company_name", 0.19}}, {{"S-company_name", 0.43}}, {{"S-company_name", 0.59}}});
    std::vector<Span> spans = model_spans(table, emit, bare_offsets, 3, bare);
    assert(refined(bare, spans) == (V{"COMPANY_NAME:Priya", "COMPANY_NAME:Raman"}));
    // The same weak lean without a detected capitalized neighbor stays.
    const std::string title = "Write a Haiku About Autumn";
    const int32_t title_offsets[] = {0, 5, 5, 7, 7, 10, 10, 13, 13, 19, 19, 26};
    emit = emissions({{}, {}, {{"S-date", 0.27}}, {{"S-date", 0.42}}, {}, {}});
    assert(model_spans(table, emit, title_offsets, 6, title).empty());

    // A lone term such as a JSON key has no context: only the best path counts.
    const std::string key = "path";
    const int32_t key_offsets[] = {0, 4};
    emit = emissions({{{"S-company_name", 0.35}, {"S-date", 0.2}}});
    assert(model_spans(table, emit, key_offsets, 1, key).empty());
    emit = emissions({{{"S-first_name", 0.4}}});
    assert(model_spans(table, emit, key_offsets, 1, key).empty());

    // Invalid offsets on an uncovered weak token throw before word_start indexes text.
    {
        const std::string bad_text = "ask Priya";
        const auto bad_emit = emissions({{{"S-date", 0.40}}, {{"S-first_name", 0.99}}});
        const int32_t bad_cases[][4] = {
            {0, 0, 4, 9},
            {5, 3, 4, 9},
            {-1, 3, 4, 9},
            {0, 100, 4, 9},
        };
        for (const auto& bad_offsets : bad_cases) {
            bool threw = false;
            try {
                (void)model_spans(table, bad_emit, bad_offsets, 2, bad_text);
            } catch (const std::runtime_error& err) {
                threw = std::string(err.what()) == "invalid model span";
            }
            assert(threw);
        }
        // A valid non-neighbor weak token ending at text.size() is accepted.
        const int32_t edge_offsets[] = {0, 3, 3, 9};
        const auto edge_emit = emissions({{{"S-first_name", 0.99}}, {{"S-date", 0.40}}});
        assert(masked(bad_text, model_spans(table, edge_emit, edge_offsets, 2, bad_text)) == V{"PERSON:ask"});
    }

    // Capitalized words after a name join it; common capitalized words don't.
    assert(refined("Call John Example tomorrow", {{5, 9, "PERSON"}}) == V{"PERSON:John Example"});
    assert(refined("Send to Maria Garcia-Lopez", {{8, 13, "PERSON"}}) == V{"PERSON:Maria Garcia-Lopez"});
    assert(refined("Schedule Liam O'Connor Today", {{9, 13, "PERSON"}}) == V{"PERSON:Liam O'Connor"});
    assert(refined("Tell John Monday", {{5, 9, "PERSON"}}) == V{"PERSON:John"});
    assert(refined("Tell John and Mia", {{5, 9, "PERSON"}}) == V{"PERSON:John"});
    assert(refined("Use John's API", {{4, 8, "PERSON"}}) == V{"PERSON:John"});
    // Partial word tokens and two-part names become one whole-word alias.
    assert(refined("priya raman needs forms", {{2, 5, "PERSON"}, {6, 11, "PERSON"}}) == V{"PERSON:priya raman"});
    assert(refined("Priya Raman, 42", {{0, 5, "PERSON"}, {6, 11, "PERSON"}}) == V{"PERSON:Priya Raman"});
    assert(refined("Priya, Raman", {{0, 5, "PERSON"}, {7, 12, "PERSON"}}) == (V{"PERSON:Priya", "PERSON:Raman"}));
    assert(refined("Priya, Raman", {{7, 12, "PERSON"}, {0, 5, "PERSON"}}) == (V{"PERSON:Priya", "PERSON:Raman"}));
    assert(refined("Call John Doe", {{5, 9, "ORG"}, {5, 13, "EMAIL"}}) == (V{"EMAIL:John Doe", "ORG:John"}));
    // Equal-range spans keep insertion order (pattern_spans before model_spans), matching replace().
    {
        std::string many;
        for (int i = 0; i < 32; ++i) many += "x@e.co ";
        std::vector<Span> spans = pattern_spans(many);
        assert(spans.size() == 32);
        V expected;
        for (size_t i = 0; i < 32; ++i) {
            spans.push_back({spans[i].start, spans[i].end, "PERSON"});
            expected.push_back("EMAIL:x@e.co");
            expected.push_back("PERSON:x@e.co");
        }
        assert(refined(many, std::move(spans)) == expected);
    }
    std::cout << "detection tests passed\n";
}
