# Swift OpenMedKit experiment

This proof of concept is **not yet built or smoke-tested**. The selected Apple
Command Line Tools lack the Metal compiler (`xcrun -find metal` fails). It needs
an available Xcode toolchain with Metal; this experiment does not change the
selected toolchain or install software. Run from the repository root:

```fish
make -C native build
printf 'Mira Vale visited on June 8.\n' | .local/detect /path/to/local/model
```

The build pins OpenMedKit to commit `ae625da232320d6310b28f9ea71524df0a3d4aa1`,
uses at most three jobs, and places SwiftPM caches and outputs in `.local/`.
It downloads public SwiftPM dependencies. SwiftPM may also use its platform
credential and trust configuration. The runtime loads only local model files.

The executable requests all model-detected entities without smart merging or
confidence filtering and replaces their Unicode-scalar spans. Overlapping spans
are unioned. Lines over 131,072 UTF-8 bytes fail instead of risking silent token
truncation. Errors terminate the process; stdout contains only result lines.
This is an experiment, not a guarantee of complete PII detection.

OpenMedKit supplies the native MLX model, byte-level tokenizer and BIOES/Viterbi
decoder. The model manifest declares 8-bit affine quantization with group size
64, but its `config.json` has no `quantization` entry. At the pinned commit,
`OpenMedMLXModelLoader.loadPrivacyFilter` checks only configuration
quantization, not manifest quantization, before installing quantized layers.
This likely blocks these weights even with Metal; loading is unverified. Fix
upstream or use a compatible artifact before running inference.

Its SwiftPM package declares MLX, MLX LM, Transformers, ZIP and speech
dependencies; dependency resolution and compilation were not attempted.
