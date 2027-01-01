#ifndef NEURALYZER_HTTP_SERVER_H
#define NEURALYZER_HTTP_SERVER_H

#ifdef __cplusplus
#include <json.hpp>
#include <string>

struct ChatInput {
    std::string text;
    bool stream;
};

// Pure request validator for POST /v1/chat/completions, exposed for http_server_test.cpp.
int validate_chat_request(const nlohmann::json &body, ChatInput &out);

extern "C" {
#endif

typedef struct pf_ctx pf_ctx;

/* Blocks on 127.0.0.1:8787. Returns nonzero if the server cannot run. */
int neuralyzer_http_serve(pf_ctx *model);

#ifdef __cplusplus
}
#endif
#endif
