# Neuralyzer

<img width="600" height="600" style="text-align:center;" alt="neuralyzer" src="https://github.com/user-attachments/assets/60c9fb04-31bb-49e6-84b4-66b04b7e0b6b" />


Neuralyzer runs a privacy model on your Mac. Give it a prompt and it hands you back the same prompt with personal details replaced by placeholders. Once installed, it starts with one command and works entirely offline.

Say you want help writing an email:

> I was charged twice. Draft a refund request and ask them to reply to jane@example.org.

Here's what you can send to your usual AI assistant:

> I was charged twice. Draft a refund request and ask them to reply to `[EMAIL_1]`.

The assistant has enough context to write the email without knowing your address. If you use [Pi](#use-it-with-pi), Neuralyzer can put the address back in the finished draft on your Mac.

## How it works

Three pieces run locally on Apple Silicon:

1. The **model**, [OpenMed Nemotron Q8](https://huggingface.co/LocalAI-io/privacy-filter-nemotron-GGUF), marks personal details in the text. It doesn't answer your prompt.
2. The **inference engine**, [privacy-filter.cpp](https://github.com/localai-org/privacy-filter.cpp), runs the model through GGML. It uses the CPU by default or Apple's Metal GPU if you prefer.
3. The **local service** checks for patterns the model might miss, like phone numbers and credit card numbers, then swaps each match for a placeholder.

By default, Neuralyzer forgets the original values after each request. Open a session and the same email address gets the same placeholder across turns. The service keeps that mapping in memory until you close the session, restart the service or leave the session idle for 30 minutes.

Review the result before sharing sensitive text. The model can miss details, and the story itself may still identify you.

## Install and run

You'll need an Apple Silicon Mac running macOS 15 or later, Apple's Command Line Tools and Blood 0.0.25 on your `PATH`.

```fish
git clone https://github.com/k4ush/neuralyzer.git
cd neuralyzer
make install
make start
```

The installer downloads the model (about 1.64 GB) and builds the service. You can close the terminal after `make start`. macOS loads the model on the first request and frees the memory after about 30 seconds of inactivity once all sessions close.

Try the local API:

```fish
curl -s http://127.0.0.1:8787/scrub --json '{"text":"Email jane@example.org"}'
```

```json
{"text":"Email [EMAIL_1]"}
```

For reversible scrubbing, send `{}` to `POST /sessions`. Keep the returned `session` value private. Pass it in the `X-Neuralyzer-Session` header when you post text to `/scrub` and the reply to `/restore`.

Run `make status` to check the service. `waiting` means it's listening without the model loaded. To start it automatically at login, use `make start LOGIN=1`. Run `make stop` to stop it and disable automatic startup.

## Use it with Pi

The optional Pi extension saves you the copy and paste. It scrubs supported requests before Pi sends them to your usual provider, then restores placeholders in the finished reply. You may see placeholders while the answer streams. Tool arguments stay masked.

With the local service set up, install the extension once and start Pi with scrubbing on:

```fish
pi install npm:@pi-kaush/pi-neuralyzer
pi --neuralyzer
```

The flag locks scrubbing on for the whole run (🔒). Plain `pi` starts with scrubbing off. Type `/neuralyzer` while Pi is idle to turn it on (🛡️). If you turn it off again, Pi may send the original conversation history on the next turn.

If scrubbing fails, the extension blocks the request. If the local session expires, start a new Pi session.

For text chat, you can use Pi’s ChatGPT subscription (`openai-codex`), OpenRouter (Chat Completions or Anthropic Messages), or `claude-code` with the [k4ush adapter fork](https://github.com/k4ush/pi-claude-code). Older Claude Code adapters lack the hook Neuralyzer needs, so it blocks them. Click the shield beside a masked prompt to see what Pi sent.

Neuralyzer blocks images, attachments, unknown request fields and lines longer than 32,000 characters. Some tool arguments and signed reasoning formats can also block a turn. Start a new session if Pi keeps replaying unsupported history.

The extension covers supported chat requests only. Other extensions, tools and background tasks can send text independently. Pi history can contain the originals, and your provider can still link requests to your account.

[MIT License](LICENSE)
