// Tests detector_start() diagnostics and cleanup with stubbed engine symbols.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "detector.h"
#include "http_server.h"
#include "pf.h"

int detector_start(void);
void detector_stop(void);

struct pf_ctx {
    const char *error;
};

static struct pf_ctx fake_model;
static struct pf_ctx *next_model;
static int next_label_result;
static int load_calls;
static int label_calls;
static int free_calls;
static pf_ctx *last_freed;
static char last_path[128];
static char last_device[64];
static char last_label_path[128];

pf_ctx *pf_load(const char *gguf_path, const char *device, int n_threads) {
    (void)n_threads;
    load_calls++;
    snprintf(last_path, sizeof(last_path), "%s", gguf_path ? gguf_path : "");
    snprintf(last_device, sizeof(last_device), "%s", device ? device : "");
    return next_model;
}

const char *pf_last_error(const pf_ctx *ctx) { return ctx ? ctx->error : "NULL context"; }

void pf_free(pf_ctx *ctx) {
    free_calls++;
    last_freed = ctx;
}

int pf_classify(pf_ctx *ctx, const char *text, size_t len, float threshold, pf_entity **out, size_t *n_out) {
    (void)ctx;
    (void)text;
    (void)len;
    (void)threshold;
    (void)out;
    (void)n_out;
    return -1;
}

void pf_entities_free(pf_entity *ents, size_t n) {
    (void)ents;
    (void)n;
}

int detection_load_labels(const char *path) {
    label_calls++;
    snprintf(last_label_path, sizeof(last_label_path), "%s", path ? path : "");
    return next_label_result;
}

int neuralyzer_http_serve(pf_ctx *model) {
    (void)model;
    return 1;
}

static int capture_start(char *buf, size_t cap) {
    int fds[2];
    assert(pipe(fds) == 0);
    fflush(stderr);
    int saved = dup(STDERR_FILENO);
    assert(saved >= 0);
    assert(dup2(fds[1], STDERR_FILENO) >= 0);
    close(fds[1]);
    int rc = detector_start();
    fflush(stderr);
    assert(dup2(saved, STDERR_FILENO) >= 0);
    close(saved);
    ssize_t n = read(fds[0], buf, cap - 1);
    assert(n >= 0);
    buf[n] = '\0';
    close(fds[0]);
    return rc;
}

static void run_case(const char *name) {
    char err[256];
    if (strcmp(name, "usage") == 0) {
        assert(capture_start(err, sizeof(err)) == 1);
        assert(strcmp(err, "usage: detect MODEL.gguf\n") == 0);
        assert(load_calls == 0 && label_calls == 0 && free_calls == 0);
    } else if (strcmp(name, "alloc_fail") == 0) {
        next_model = NULL;
        assert(capture_start(err, sizeof(err)) == 1);
        assert(strcmp(err, "model load failed: allocation failed\n") == 0);
        assert(strcmp(last_path, "model.gguf") == 0);
        assert(strcmp(last_device, "cpu") == 0);
        assert(load_calls == 1 && label_calls == 0 && free_calls == 1 && last_freed == NULL);
    } else if (strcmp(name, "model_fail") == 0) {
        fake_model.error = "bad gguf";
        next_model = &fake_model;
        assert(capture_start(err, sizeof(err)) == 1);
        assert(strcmp(err, "model load failed: bad gguf\n") == 0);
        assert(strcmp(last_path, "model.gguf") == 0);
        assert(strcmp(last_device, "gpu") == 0);
        assert(load_calls == 1 && label_calls == 0 && free_calls == 1 && last_freed == &fake_model);
        detector_stop();
        assert(free_calls == 2 && last_freed == NULL);
    } else if (strcmp(name, "label_fail") == 0) {
        fake_model.error = NULL;
        next_model = &fake_model;
        next_label_result = 1;
        assert(capture_start(err, sizeof(err)) == 1);
        assert(strcmp(err, "label load failed\n") == 0);
        assert(strcmp(last_label_path, "model.gguf") == 0);
        assert(load_calls == 1 && label_calls == 1 && free_calls == 1 && last_freed == &fake_model);
        detector_stop();
        assert(free_calls == 2 && last_freed == NULL);
    } else if (strcmp(name, "ok") == 0) {
        fake_model.error = NULL;
        next_model = &fake_model;
        next_label_result = 0;
        assert(capture_start(err, sizeof(err)) == 0);
        assert(strcmp(err, "") == 0);
        assert(strcmp(last_path, "model.gguf") == 0);
        assert(strcmp(last_device, "cpu") == 0);
        assert(strcmp(last_label_path, "model.gguf") == 0);
        assert(load_calls == 1 && label_calls == 1 && free_calls == 0);
        detector_stop();
        assert(free_calls == 1 && last_freed == &fake_model);
    } else {
        fprintf(stderr, "unknown test case: %s\n", name);
        abort();
    }
}

static void spawn_case(const char *exe, const char *name, const char *device) {
    pid_t pid = fork();
    assert(pid >= 0);
    if (pid == 0) {
        setenv("DETECTOR_TEST_CASE", name, 1);
        if (device) setenv("PF_DEVICE", device, 1);
        else unsetenv("PF_DEVICE");
        char *child_argv[] = {(char *)exe, (char *)"model.gguf", NULL};
        execv(exe, child_argv);
        _exit(127);
    }
    int status = 0;
    assert(waitpid(pid, &status, 0) == pid);
    assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

int main(int argc, char **argv) {
    const char *name = getenv("DETECTOR_TEST_CASE");
    if (name) {
        assert(argc == 2);
        run_case(name);
        return 0;
    }
    assert(argc == 1);
    run_case("usage");
    spawn_case(argv[0], "alloc_fail", NULL);
    spawn_case(argv[0], "model_fail", "gpu");
    spawn_case(argv[0], "label_fail", NULL);
    spawn_case(argv[0], "ok", NULL);
    puts("detector tests passed");
    return 0;
}
