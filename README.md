# Ferryman

> Carries your prompts across to the other side.

Ferryman is a bridge that drives LLM **web chat interfaces** through a real browser
([Camoufox](https://camoufox.com), an anti-detect Firefox, controlled by Playwright) and exposes them as an **OpenAI-compatible API**
(`/v1/chat/completions`, streaming included), so tools like
[OpenCode](https://opencode.ai) can use them as if they were regular model providers.

## Status

🚧 Early development. Two sites are supported for now:

- **Qwen** (chat.qwen.ai): Qwen4-Max, signed in, ~1M-token prompts, thinking
  and effort levels. The one to use for real work.
- **ChatGPT** (chatgpt.com): logged out, ~24k-token context. Needs no account.

Both stream their replies and support **tool calling**, so OpenCode can read and
edit files and run commands through them. There's also an `echo` test model.

## Models

| Model     | Backend                                  | Notes |
| --------- | ---------------------------------------- | ----- |
| `qwen`    | [chat.qwen.ai](https://chat.qwen.ai), signed in ([setup](#signing-in-qwen)) | **Qwen4-Max**; the mode (Fast, Auto or Thinking) follows the requested [effort](#effort-levels-qwen). Streams Markdown and its thinking. Long prompts are sent as a `.txt` attachment; it answered prompts of up to ~1M tokens in testing (configured as 1M; very long ones may be read by retrieval rather than in full). |
| `chatgpt` | [chatgpt.com](https://chatgpt.com), logged out | Whatever model ChatGPT serves anonymous users. Streams Markdown. Context of **~24k tokens** (configured as 20k for safety). |
| `echo`    | built in                                 | Replies with your last message; for testing. |

How it works: each request opens a new chat on the site, sends the
conversation as a single message (or, for Qwen, as an attached `.txt` file when
it's too long for the message box) and streams the reply back by reading the
page's own response stream (so you get real Markdown, not scraped page text).
ChatGPT runs in a fresh, private, logged-out session every time; Qwen runs in
your saved, signed-in profile.

### Signing in (Qwen)

Qwen needs a free chat.qwen.ai account. Sign in once, with Ferryman **not**
running (a profile can only be open in one browser at a time):

```sh
npm start -- login qwen
```

A browser window opens on chat.qwen.ai: sign in, then close the window. The
login is saved in `profiles/qwen` in the Ferryman folder (git-ignored; set
`FERRYMAN_PROFILES` to keep profiles elsewhere). If the login expires, Ferryman
returns an error asking you to run the command again.

### Limitations

- One request at a time per site; others wait in line. Cancelling a request
  in the client stops it at once and frees the site for the next one.
- Each request starts a new conversation on the site: the whole history is sent
  every time (the same way the OpenAI API works), which adds a few seconds of
  overhead per request.
- Qwen: every request appears as a new chat in your chat.qwen.ai history.
  Its thinking is passed on as `reasoning_content`, which OpenCode shows as
  the model's thinking; note that it's Qwen's summary of its thinking, not
  the raw chain of thought.
- Qwen: each request waits ~5 s for the page to finish loading before picking
  the model (otherwise the page switches it back to its default), and Qwen
  itself takes a while to read long attachments, so expect ~20 s or more
  before a long prompt's reply starts.
- Anonymous ChatGPT has a context window of roughly 24k tokens, for the whole
  conversation, not just one message. A prompt that's too long is rejected and
  Ferryman returns an OpenAI-style `400 context_length_exceeded` error. Ferryman
  estimates ~4 characters per token, which undercounts code and JSON (~3.5), so
  the example config tells OpenCode the limit is 20k tokens to leave a margin.
- Anonymous ChatGPT allows only 5 messages per conversation before asking you
  to log in, and silently forgets the oldest messages once a conversation
  exceeds its window. Ferryman avoids both by sending each request as a single
  message in a fresh conversation. It also has its own rate limits.

### Tool calling

The chat sites have no tool calling of their own, so Ferryman emulates it:

1. The tools a client sends (OpenAI JSON Schemas) are described in the prompt as
   compact signatures, together with a calling convention: the model replies
   with fenced `tool_call` code blocks holding `{"name": ..., "arguments": ...}`.
   The prompt explains, in the user's voice, that a bridge runs these blocks,
   with a worked example. Without that framing the model refuses ("I can't
   access files") or pretends it did the work.
2. Earlier tool calls and their results are written back into the prompt in
   the same format.
3. While the reply streams, Ferryman spots `tool_call` blocks, repairs small
   JSON mistakes, checks the tool exists and returns proper OpenAI `tool_calls`
   (`finish_reason: "tool_calls"`). Unusable blocks are shown as text with a note.
4. If the model still refuses or fakes a result when given a new task, the
   reply is discarded and the request retried in a fresh session (up to 3
   attempts). The client never sees the discarded reply.

`tool_choice` is supported (`auto`, `none`, `required` or a specific function).
Expect some overhead per step, as every tool round trip is a new chat on the
site.

## Requirements

- [Node.js](https://nodejs.org) 24 or newer (tested on Linux and Windows; macOS may work but is untested)
- The [Camoufox](https://camoufox.com) browser, installed once after `npm install`:

  ```sh
  npx camoufox fetch
  ```

  It needs about **2.4 GB** of disk space (mostly bundled fonts) and goes in your
  user cache folder: `~/.cache/camoufox` on Linux, `~/Library/Caches/camoufox` on
  macOS, `%LOCALAPPDATA%\camoufox\camoufox\Cache` on Windows. Ferryman will not
  download it for you; if it's missing, requests that need a browser fail with a
  message telling you to run the command above.

## Quick start

```sh
git clone https://github.com/CantarinoG/Ferryman.git
cd Ferryman
npm install
npx camoufox fetch   # one-time browser download
npm run build
npm start            # or, during development: npm run dev
```

The server listens on `http://127.0.0.1:8642/v1` by default.

```sh
curl http://127.0.0.1:8642/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"chatgpt","messages":[{"role":"user","content":"hello"}]}'
```

### Options

| Flag           | Environment variable | Default     |
| -------------- | -------------------- | ----------- |
| `-H, --host`   | `FERRYMAN_HOST`      | `127.0.0.1` |
| `-p, --port`   | `FERRYMAN_PORT`      | `8642`      |
| `--headed`     | `FERRYMAN_HEADED=1`  | headless    |

The browser runs headless and only starts when a model that needs it is used;
`--headed` shows its window, which is handy for debugging. With Qwen there's
one window, which stays open (blank) between requests and is reused; if you
close it, the next request opens a new one. Set
`FERRYMAN_DEBUG=1` to also log each step of a request (page loaded, model
picked, file attached, reply started, …) with timestamps.

Run `npm start -- --help` for the full list.

## Using with OpenCode

Add a `ferryman` provider to your OpenCode config — either the global one
(`~/.config/opencode/opencode.json`; on Windows `%USERPROFILE%\.config\opencode\opencode.json`)
or an `opencode.json` in your project. Ready-to-copy configs are in
[`examples/`](examples):

| File | Models |
| ---- | ------ |
| [`opencode-qwen.json`](examples/opencode-qwen.json) | Qwen only |
| [`opencode-chatgpt.json`](examples/opencode-chatgpt.json) | ChatGPT only |
| [`opencode.json`](examples/opencode.json) | Qwen, ChatGPT and `echo` |

### Example: Qwen

Sign in first ([how](#signing-in-qwen)), then:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ferryman": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ferryman",
      "options": { "baseURL": "http://127.0.0.1:8642/v1" },
      "models": {
        "qwen": {
          "name": "Qwen4-Max (web, signed in, ~1M tokens)",
          "limit": { "context": 1000000, "output": 16000 },
          "reasoning": true,
          "variants": {
            "low": { "reasoningEffort": "low" },
            "medium": { "reasoningEffort": "medium" },
            "high": { "reasoningEffort": "high" }
          }
        }
      }
    }
  }
}
```

With Ferryman running:

```sh
opencode run -m ferryman/qwen "hello"
```

### Example: ChatGPT

No account needed:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ferryman": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ferryman",
      "options": { "baseURL": "http://127.0.0.1:8642/v1" },
      "models": {
        "chatgpt": {
          "name": "ChatGPT (web, logged out, max ~20k tokens)",
          "limit": { "context": 20000, "output": 8000 }
        }
      }
    }
  }
}
```

With Ferryman running:

```sh
opencode run -m ferryman/chatgpt "hello"
```

To have both, put both entries under `models` (as in
[`examples/opencode.json`](examples/opencode.json)). Inside OpenCode, pick a
**Ferryman** model with `/models`.

The `limit.context` value tells OpenCode how big the model's context is, so it
can compact long conversations before they exceed what the site accepts.

### Effort levels (Qwen)

The `variants` make OpenCode's effort setting work for Qwen: OpenCode sends
`reasoning_effort` and Ferryman picks chat.qwen.ai's mode to match:
**low → Fast**, **medium → Auto**, **high → Thinking** (Thinking when no effort
is chosen). On the command line, pick one with `-m ferryman/qwen#low`.

> **`Model unavailable: ferryman/echo`?** OpenCode runs a background service that
> caches its config. After editing `opencode.json`, run `opencode service restart`.
> Also make sure Ferryman is running (`npm start`).

## Development

```sh
npm run dev        # run from source with auto-reload
npm test           # run the test suite (the real-browser test is skipped
                   # if Camoufox isn't installed)
npm run typecheck  # type-check without emitting
```

## Architecture

```
OpenCode / any OpenAI client
        │  POST /v1/chat/completions (SSE)
        ▼
  Ferryman HTTP server
        │
        ▼
  Web chat provider (shared): prompt + tool-call emulation, one request at a time
        │  + a small site definition per website (selectors, stream parser, …)
        ▼
  Playwright + Camoufox
        │  ChatGPT: a fresh private browser context per request
        │  Qwen: one browser on your saved profile, one reused window
        ▼
  Web chat UI (its own reply stream is tapped to read the answer)
```

## Disclaimer

Automating consumer chat websites may violate their Terms of Service and can break
whenever the site's UI changes. Use at your own risk and only with accounts you own.
