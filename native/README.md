# Blood + privacy-filter.cpp

A macOS native line filter using Blood 0.0.25 (store vintage `#e480e909`) and the privacy-filter.cpp C ABI. The model loads once. Each input line produces one flushed output line; model entity spans become `[REDACTED]`. The engine defaults to CPU with threshold 0.0 and no additional detection rules. Diagnostics go to stderr. This is an experiment, not a guarantee that every sensitive entity is detected.

## Setup

Requires Apple Command Line Tools, `blood`, `uv`, `git`, and `curl`. The build uses the `cmake==3.31.6` uv tool and keeps its cache and build products under `.local/`; Python is not needed at runtime.

If the engine checkout does not already exist, create it. If it does exist, reuse it only after checking its state; do not overwrite local work. The build requires the exact revisions shown.

```fish
git clone https://github.com/localai-org/privacy-filter.cpp.git ~/dev/oss/privacy-filter.cpp
git -C ~/dev/oss/privacy-filter.cpp checkout 3b87bf8793f440a20fe8b2dcd00f6f27e3bfd69d
git -C ~/dev/oss/privacy-filter.cpp submodule update --init --recursive
```

The pinned ggml submodule is `3af5f5760e19a96427f5f7a93b79cbdf3d4b265b`.

From the repository root, download the pinned model revision and verify its SHA-256:

```fish
mkdir -p .local
curl -fL https://huggingface.co/LocalAI-io/privacy-filter-nemotron-GGUF/resolve/e634116ac4f395b071e380b083c807895cb3f39f/privacy-filter-nemotron-q8.gguf -o .local/privacy-filter-nemotron-q8.gguf
shasum -a 256 .local/privacy-filter-nemotron-q8.gguf
# 2ec11c154e572a2686f4d77e861b7f74e6917e09638fe9bd27156d48bd99e21a
make -C native build
```

## Run

```fish
printf 'Contact Jane Doe at jane.doe@example.com.\nThe weather is sunny.\n' | .local/detect .local/privacy-filter-nemotron-q8.gguf
```

The executable also accepts interactive input and emits a result before the next line. It treats LF as the line separator and preserves other bytes, including a CR before LF. It exits nonzero on model, inference, span validation, or I/O failure. The engine reports UTF-8 byte offsets. Long inputs are subject to the engine's windowing and memory limits.

For Metal on Apple Silicon, run `env PF_DEVICE=gpu .local/detect .local/privacy-filter-nemotron-q8.gguf`. The GPU can process longer inputs faster but used more memory in local tests.

The optional comparison uses the original Python checkout as a baseline. Run `python3 native/compare.py /path/to/neuralyzer` after `make install` in that checkout. It measures model-only line processing, without HTTP or deterministic masking. Each backend receives the same invented text. RSS is a process snapshot, not a measure of all GPU allocations.
