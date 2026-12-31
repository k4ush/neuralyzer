#include "privacy.h"

#include <cassert>
#include <iostream>
#include <regex>
#include <stdexcept>
#include <vector>

static std::vector<Span> detected;
static const Detector fake_detect = [](const std::string &) { return detected; };

template <typename E, typename F> void rejects(F fn) {
    bool caught = false;
    try { fn(); } catch (const E &) { caught = true; }
    assert(caught);
}

int main() {
    SessionId id = create_session();
    SessionId other = create_session();
    assert(std::regex_match(id.str(), std::regex("[0-9a-f]{64}")) && id != other);
    detected = {{6, 11, "person"}, {0, 5, "PERSON"}, {12, 25, "email"}};
    assert(scrub_text(fake_detect, "Alice Alice a@example.com", id) ==
           "[PERSON_1] [PERSON_1] [EMAIL_1]");
    assert(restore_text("[PERSON_1] [EMAIL_1] [PERSON_9]", id) ==
           "Alice a@example.com [PERSON_9]");
    assert(restore_text("[PERSON_1]", other) == "[PERSON_1]");
    detected = {{0, 3, "account"}};
    assert(scrub_text(fake_detect, "123", id) == "[ACCOUNT_1]");
    assert(scrub_text(fake_detect, "123", std::nullopt) == "[ACCOUNT_1]");
    detected.clear();
    assert(scrub_text(fake_detect, "Send to 123", id) == "Send to [ACCOUNT_1]");
    assert(scrub_text(fake_detect, "Send to 123", other) == "Send to 123");
    {
        SessionId wb = create_session();
        detected = {{0, 3, "account"}};
        assert(scrub_text(fake_detect, "123", wb) == "[ACCOUNT_1]");
        detected = {{0, 4, "person"}};
        assert(scrub_text(fake_detect, "mark", wb) == "[PERSON_1]");
        detected = {{0, 3, "person"}};
        assert(scrub_text(fake_detect, "xé", wb) == "[PERSON_2]");
        detected = {{0, 14, "phone"}};
        assert(scrub_text(fake_detect, "(555) 867-5309", wb) == "[PHONE_1]");
        detected = {{0, 5, "person"}};
        assert(scrub_text(fake_detect, "Jo Jo", wb) == "[PERSON_3]");
        detected.clear();
        struct Case { const char *input; const char *expected; };
        const Case cases[] = {
            {"Send to 123", "Send to [ACCOUNT_1]"},
            {"(123)", "([ACCOUNT_1])"},
            {"123-456", "[ACCOUNT_1]-456"},
            {"call (555) 867-5309.", "call [PHONE_1]."},
            {"x(555) 867-5309", "x[PHONE_1]"},
            {"xé y", "[PERSON_2] y"},
            {"12345", "12345"},
            {"0123", "0123"},
            {"foo_123", "foo_123"},
            {"123_bar", "123_bar"},
            {"1234 123", "1234 [ACCOUNT_1]"},
            {"markdown", "markdown"},
            {"bookmark", "bookmark"},
            {"xéy", "xéy"},
            {"(555) 867-53098", "(555) 867-53098"},
            {"xJo Jo Jo", "xJo [PERSON_3]"},
        };
        for (const auto &c : cases) assert(scrub_text(fake_detect, c.input, wb) == c.expected);
        drop_session(wb);
    }
    detected = {{1, 4, "person"}, {3, 6, "email"}, {1, 3, "other"}};
    assert(scrub_text(fake_detect, "abcdefg", id) == "a[PERSON_2]g");
    assert(restore_text("a[PERSON_2]g", id) == "abcdefg");
    detected = {{1, 3, "person"}};
    assert(scrub_text(fake_detect, "xéy", id) == "x[PERSON_3]y");
    detected = {{2, 3, "person"}};
    rejects<std::runtime_error>([&] { scrub_text(fake_detect, "xéy", id); });
    detected = {{0, 99, "person"}};
    rejects<std::runtime_error>([&] { scrub_text(fake_detect, "x", id); });
    detected = {{0, 3, "person"}};
    rejects<std::invalid_argument>([&] { scrub_text(fake_detect, "Bob [PERSON_4]", id); });
    assert(scrub_text(fake_detect, "Bob", id) == "[PERSON_4]");
    assert(restore_text("[PERSON_4] [PERSON_99]", id) == "Bob [PERSON_99]");
    std::string many;
    detected.clear();
    for (int i = 0; i < 4097; ++i) {
        size_t start = many.size();
        many += std::to_string(i);
        detected.push_back({start, many.size(), "account"});
        many += ' ';
    }
    rejects<LimitExceeded>([&] { scrub_text(fake_detect, many, other); });
    assert(restore_text("[ACCOUNT_1]", other) == "[ACCOUNT_1]");
    {
        // Repeated aliases expanding past max_body_bytes (400,000) must be rejected.
        SessionId cap = create_session();
        std::string big(10000, 'a');
        detected = {{0, big.size(), "account"}};
        assert(scrub_text(fake_detect, big, cap) == "[ACCOUNT_1]");
        std::string at_limit;
        for (int i = 0; i < 40; ++i) at_limit += "[ACCOUNT_1]";
        assert(restore_text(at_limit, cap) == std::string(max_body_bytes, 'a'));
        rejects<LimitExceeded>([&] { restore_text(at_limit + "[ACCOUNT_1]", cap); });
        drop_session(cap);
    }
    drop_session(id);
    rejects<SessionMissing>([&] { restore_text("x", id); });
    rejects<SessionMissing>([&] { scrub_text(fake_detect, "x", id); });
    rejects<SessionMissing>([&] { drop_session(id); });
    drop_session(other);
    const auto t0 = std::chrono::steady_clock::time_point{};
    auto idle = create_session(t0);
    assert(expire_sessions(t0 + std::chrono::minutes(29)));
    assert(restore_text("ok", idle, t0) == "ok");
    assert(!expire_sessions(t0 + std::chrono::minutes(30)));
    rejects<SessionMissing>([&] { restore_text("expired", idle, t0 + std::chrono::minutes(30)); });
    std::vector<SessionId> ids;
    for (int i = 0; i < 128; ++i) ids.push_back(create_session());
    rejects<LimitExceeded>([] { create_session(); });
    for (const auto &s : ids) drop_session(s);
    std::cout << "session tests passed\n";
}
