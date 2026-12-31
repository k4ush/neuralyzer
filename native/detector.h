#ifndef NEURALYZER_DETECTOR_H
#define NEURALYZER_DETECTOR_H

typedef struct pf_ctx pf_ctx;

#ifdef __cplusplus
#include "privacy.h"
#include <string>
#include <vector>

std::vector<Span> detect(pf_ctx*, const std::string&);
#endif

#endif
