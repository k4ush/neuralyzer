#pragma once

#include "privacy.h"

// Engine-internal decoder. install.sh pins privacy-filter.cpp by hash.
#include <ner.h>

// Pure stages of detect(), exposed for detection_test.cpp.
std::vector<Span> pattern_spans(const std::string& text);
std::vector<Span> model_spans(const pf::ner::label_table& table, const std::vector<float>& emit,
                              const int32_t* offsets, size_t tokens, const std::string& text);
std::vector<Span> refine_spans(const std::string& text, std::vector<Span> spans);
