#include <crt_externs.h>
#include <stdlib.h>
#include <stdint.h>
#include <stdio.h>
#include <limits.h>
#include "pf.h"
#include "detector.h"
#include "http_server.h"

int detector_server_mode(void) { return getenv("NEURALYZER_SERVE") != NULL; }

static pf_ctx *model;

int detector_start(void) {
    if (*_NSGetArgc() != 2) {
        fputs("usage: detect MODEL.gguf\n", stderr);
        return 1;
    }
    const char *device = getenv("PF_DEVICE");
    model = pf_load((*_NSGetArgv())[1], device ? device : "cpu", 0);
    if (!model || pf_last_error(model)) {
        fprintf(stderr, "model load failed: %s\n", model ? pf_last_error(model) : "allocation failed");
        pf_free(model);
        model = NULL;
        return 1;
    }
    if (detection_load_labels((*_NSGetArgv())[1])) {
        fputs("label load failed\n", stderr);
        pf_free(model);
        model = NULL;
        return 1;
    }
    return 0;
}

int detector_serve(void) { return neuralyzer_http_serve(model); }

int detector_process(const uint8_t *text, size_t len) {
    pf_entity *entities = NULL;
    size_t count = 0, pos = 0;
    if (len > INT32_MAX || pf_classify(model, (const char *)(len ? text : (const uint8_t *)""), len, 0.0f, &entities, &count)) {
        fputs("classification failed\n", stderr);
        return 1;
    }
    // Validate all offsets before emitting any part of the response.
    for (size_t i = 0; i < count; ++i) {
        if (entities[i].start < 0 || (size_t)entities[i].start < pos ||
            entities[i].end <= entities[i].start || (size_t)entities[i].end > len) {
            fputs("invalid model span\n", stderr);
            pf_entities_free(entities, count);
            return 1;
        }
        pos = (size_t)entities[i].end;
    }
    pos = 0;
    for (size_t i = 0; i < count; ++i) {
        size_t start = (size_t)entities[i].start;
        if (fwrite(text + pos, 1, start - pos, stdout) != start - pos || fputs("[REDACTED]", stdout) == EOF) goto error;
        pos = (size_t)entities[i].end;
    }
    if ((len > pos && fwrite(text + pos, 1, len - pos, stdout) != len - pos) || putchar('\n') == EOF || fflush(stdout) == EOF) goto error;
    pf_entities_free(entities, count);
    return 0;
error:
    pf_entities_free(entities, count);
    return 1;
}

void detector_stop(void) { pf_free(model); model = NULL; }
