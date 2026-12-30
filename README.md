# Neuralyzer

Replace personal details with placeholders on an Apple Silicon Mac. Send `Email jane@example.org` and get `Email [EMAIL_1]`. With a session, you can swap the placeholders back locally. This is **pseudonymization**, not a guarantee of anonymity.

Neuralyzer never calls another AI provider. No login, API key, Python or Ollama is required to run the server.

## Install and start

Use an Apple Silicon Mac with macOS 15+, Apple Command Line Tools and Blood 0.0.25 on your PATH. From the checkout:

```fish
make install
make start
```

Install downloads and checks the model (about 1.64 GB), build tools and dependencies under `.local/`. Run `make start` once per Mac login. It registers an on-demand service with macOS `launchd` at `http://127.0.0.1:8787`. You can close the terminal.

| Command | What it does |
| --- | --- |
| `make start` | Listen on localhost until logout, without loading the model. |
| `make status` | Report `waiting` (ready for a request), `running` with a health check, or `stopped`. |
| `make stop` | Stop listening, forget mappings and remove this checkout's login registration if enabled. |

For automatic startup at future logins, use `make start LOGIN=1` instead. This links a per-user LaunchAgent to this checkout. Run `make stop` before moving the checkout, rebuilding or changing devices.

The first local request, including a health check from Pi, loads the model. With no open sessions, the worker exits after about 30 seconds without requests. An open session keeps its mappings until it closes or expires. The next connection starts a new worker, even after a crash, but lost mappings cannot be recovered.

Try it from the same terminal:

```fish
curl -s http://127.0.0.1:8787/scrub --json '{"text":"Email jane@example.org"}'
```

```json
{"text":"Email [EMAIL_1]"}
```

## Choose how to use it

| Client | What gets sent | What you get |
| --- | --- | --- |
| curl or a local app | One text field to `/scrub` | Text with typed placeholders |
| Pi or another OpenAI Chat Completions client | A request to the local model `neuralyzer` | Only the last user message, scrubbed. No answers or tool execution. |
| Pi with the optional extension | Supported outgoing text goes through Neuralyzer before Pi calls your usual model | An AI answer with placeholders restored locally after streaming finishes |

### Use the local model in Pi

Merge the provider below into `~/.pi/agent/models.json`. The literal `local` satisfies the client; it isn't a credential. Never put a real key here.

```json
{
  "providers": {
    "neuralyzer": {
      "baseUrl": "http://127.0.0.1:8787/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{ "id": "neuralyzer" }]
    }
  }
}
```

```fish
pi --model neuralyzer/neuralyzer --no-tools --no-session -p 'Email jane@example.org'
```

Review the output. To use a stronger model, copy **only the scrubbed text into a fresh session**. Switching models in the same chat can send the original history. Other Pi extensions can also make independent requests.

### Use the optional Pi extension instead

The npm package contains only the Pi extension. Register the local service with `make start` as above, then install the extension in Pi:

```fish
pi install npm:@pi-kaush/pi-neuralyzer
pi
```

To use the source checkout instead, run `pi install ./pi/neuralyzer.ts` from the repository root. Install only one copy of the extension.

Plain `pi` starts with Neuralyzer **off**, including when resuming a conversation. No server is needed while it's off. Run `/neuralyzer` while Pi is idle to turn scrubbing on for this session. Turning it off requires confirmation: your next request may include original text from earlier turns. Turning it back on cannot undo earlier disclosures.

For a sensitive session, start Pi with the extension installed and run:

```fish
pi --neuralyzer
```

This locks scrubbing on for the run. To turn it off, quit and start Pi without the flag. The flag requires the extension, not a provider key. It does **not** isolate Pi or restrict other extensions.

The first line of Pi's minimal footer shows 🛡️ when scrubbing is on and 🔒 when locked on. It reports the extension's status, not every network connection. **Unavailable** means the local service didn't pass its readiness check. **Blocked** means the extension stopped a request. It never turns itself off on failure.

| `NEURALYZER_STATUS` | Footer visibility |
| --- | --- |
| `active` (default) | Show 🛡️ or 🔒 and all warnings. Hide the off state. |
| `all` | Also show 🚫 when off. |
| `none` | Hide all Neuralyzer footer statuses, including warnings. |

For example, `env NEURALYZER_STATUS=all pi` shows the disabled icon in a normal session. The variable changes only the display, never whether Pi scrubs a request.

No keyboard shortcut is assigned. To open the same selector with a shortcut, put e.g. `{"shortcut":"ctrl+shift+y"}` in `~/.pi/agent/neuralyzer.json` (or your Pi agent directory) and reload Pi. Use a modifier plus a letter or digit. Check `/hotkeys` for conflicts.

Pi still handles your provider login. The extension creates one local mapping per Pi session, scrubs supported requests, and restores finalized assistant text. Placeholders can appear during streaming. It never restores commands or tool arguments. Don't combine the extension with the local Neuralyzer model.

- Tested locally with Chat Completions. The extension also recognizes some Responses and Messages payloads. Subscription transports and other providers are unverified.
- It processes supported system and chat text, text tool results, function descriptions and JSON string arguments. It doesn't grant or restrict tool permissions. Numeric tool arguments or schema values, Anthropic tool declarations, unsafe identifiers, unsupported options, images and opaque blocks can stop a turn.
- On a scrub failure it requests an abort and replaces the payload with an empty object. On a restore failure it leaves placeholders visible. Start a new Pi session after expiry.
- This hook isn't a security boundary. Naming, compaction, classifiers, subagents, shell commands and other extensions may bypass it. Pi history can contain original and restored text. Providers can still link requests to your account.

## Local API

| Request | Result |
| --- | --- |
| `GET /health` | Model readiness |
| `GET /v1/models` | Local model list |
| `POST /v1/chat/completions` | Scrub the last user message. Accepts text or text parts. Supports JSON and SSE. Ignores prior history, tool declarations and sampling settings. |
| `POST /sessions` with `{}` | A random session handle in the `session` field |
| `POST /scrub` with `{"text":"…"}` | Masked text. Without a session the mapping is discarded after this request. |
| `POST /restore` with `{"text":"…"}` | Original values for known placeholders in this session |
| `DELETE /sessions` | Forget this session |

Send the handle in `X-Neuralyzer-Session` for reversible scrubbing or completions, and for restore and delete. Treat the handle like a secret. Don't send it to a cloud model. Maps live in process memory and expire after 30 idle minutes, on deletion or on restart. The same placeholder can mean different things in different sessions.

Use JSON, up to 32,000 characters of input text and 400,000 bytes per request. Literal placeholders such as `[PERSON_1]` in scrub input are ambiguous and rejected. Unknown handles fail rather than starting a new session. Don't fall back to sending raw text on errors.

## Three components

| Component | Implementation | Job |
| --- | --- | --- |
| Model | [OpenMed Nemotron Q8 GGUF](https://huggingface.co/LocalAI-io/privacy-filter-nemotron-GGUF) | Detect spans across 55 categories of personal information. It doesn't generate prose. |
| Inference engine | [privacy-filter.cpp](https://github.com/localai-org/privacy-filter.cpp) and GGML | Run the model on CPU by default, or use Apple's Metal GPU via `env PF_DEVICE=gpu make start`. |
| Application | Blood entry point with native C/C++ modules | Serve the loopback API, apply pattern checks and manage reversible mappings. |

The Python reference uses MLX. This native build uses **GGML with Metal**, not MLX. On one M4 mini, short inputs favored CPU (6.1 ms versus 8.2 ms); a 1,079-character sample favored Metal (16.6 ms versus 81.6 ms). These are model-only medians on synthetic text, not end-to-end guarantees. Metal used more memory.

Patterns supplement the model for common email addresses, US phone and Social Security numbers, labeled bank numbers, payment cards and credentials. Detection can still miss names and indirect identifiers or redact harmless text. Any local process can connect. Review sensitive outputs before sharing.

## Tests

With Node 22.18+ and the installed dependencies, run `make test`. With the server running, use `make smoke` for the HTTP and Pi adapter checks. Tests use invented data. See [native experiments](native/README.md) for the raw line filter and benchmark.

To test macOS activation, run `node tests/activation.mjs` just after `make start` with no other clients. It checks session retention, idle shutdown and reactivation in about a minute.

## Publishing the Pi extension

After the initial npm release, pushes to `main` that change extension TypeScript or `package.json` run the Pi tests and check the tarball before publishing. The patch number comes from the [workflow run](https://github.com/k4ush/neuralyzer/actions/workflows/publish.yml); the manifest sets the major and minor versions. Native-only changes do not publish.

npm trusts the GitHub Actions workflow `k4ush/neuralyzer` → `publish.yml` → environment `npm`. No npm token is stored in GitHub.

## License

Neuralyzer is licensed under the [MIT License](LICENSE). Third-party dependencies and model weights retain their own licenses.
