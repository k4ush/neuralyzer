#ifndef NEURALYZER_HTTP_SERVER_H
#define NEURALYZER_HTTP_SERVER_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct pf_ctx pf_ctx;

/* Blocks on 127.0.0.1:8787. Returns nonzero if the server cannot run. */
int neuralyzer_http_serve(pf_ctx *model);

#ifdef __cplusplus
}
#endif
#endif
