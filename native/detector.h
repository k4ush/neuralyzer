#ifndef NEURALYZER_DETECTOR_H
#define NEURALYZER_DETECTOR_H

typedef struct pf_ctx pf_ctx;

#ifdef __cplusplus
extern "C" {
#endif

/* Reads the model's label names for detect(). Returns nonzero on failure. */
int detection_load_labels(const char *path);

#ifdef __cplusplus
}

#include "privacy.h"
#include <string>
#include <vector>

std::vector<Span> detect(pf_ctx*, const std::string&);
#endif

#endif
