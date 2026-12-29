# Native experiments

Run `make install` from the repository root first. The server uses typed aliases and pattern rules. To isolate model performance, the same binary also supports a raw line filter. It loads the model once and replaces detected spans with `[REDACTED]`, without rules or sessions.

```fish
printf 'Email jane@example.org\n' | .local/detect .local/privacy-filter-nemotron-q8.gguf
```

Use `env PF_DEVICE=gpu .local/detect .local/privacy-filter-nemotron-q8.gguf` for Metal. The default is CPU. The executable depends on `.local/blood-package/libdetector.dylib`.

For the optional model comparison, run `python3 native/compare.py /path/to/python-checkout` after running `make install` in the Python reference checkout. This benchmark alone needs Python. It times synthetic lines without HTTP or deterministic masking. RSS is a process snapshot, not a measure of all GPU allocations.
