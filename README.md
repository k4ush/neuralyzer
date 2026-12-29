# Neuralyzer

Redact personal identifiers on an Apple Silicon Mac. Neuralyzer runs OpenMed Nemotron 8-bit through MLX and adds pattern checks for common identifiers. It returns masked text, never forwards it to an AI provider, and needs no account or API key.

## Run locally

Install [uv](https://docs.astral.sh/uv/) and `make`. From the repository root:

```fish
make install
make start
```

Install downloads Python 3.13 if needed, a locked environment, the [model](https://huggingface.co/OpenMed/privacy-filter-nemotron-mlx-8bit) (1.49 GB of weights) and tokenizer. Start uses the local files, binds to `127.0.0.1:8787` and runs in the foreground. Stop with Ctrl-C. Check readiness with `curl http://127.0.0.1:8787/health`.

```fish
curl -s http://127.0.0.1:8787/scrub --json '{"text":"Email jane@example.org"}'
```

```json
{"text":"Email [REDACTED]"}
```

Send one JSON text field, up to 32,000 characters and 400,000 bytes per request. Browser origins and attachments are rejected. On any error, stop rather than sending the original. No restoration map is kept.

## Optional Pi adapter (experimental)

```fish
pi -e ./pi/neuralyzer.ts
```

Pi keeps your existing provider and credentials. The adapter sends strings to the local scrubber before supported chat requests. It handles a subset of Chat Completions (including function tools), Responses and Messages. Unsupported payloads, unsafe identifiers and service failures trigger an abort and an empty replacement. Provider-specific options, subscription transports and long contexts can prevent a request from working. Try synthetic data first.

This hook does not secure Pi. Separate classifiers, naming, compaction, child processes, other extensions and tools can bypass it. Pi can still save original data in local history. Provider accounts and network metadata remain linkable.

## Limits and tests

Any local process can contact the service. Use it only on a trusted machine. No access logs are enabled. Detection can miss names or combinations of facts and can mask useful text or code. Do not rely on it for anonymity or send sensitive records without reviewing the output.

Run `make test` for synthetic Python and Node tests (Node 22.18+ with TypeScript support). With `make start` running, use `node pi/smoke.mjs` to exercise the Pi handler against the real local model without contacting a provider.
