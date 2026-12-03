# Ferryman

> Carries your prompts across to the other side.

Ferryman is a bridge that drives LLM **web chat interfaces** through a real browser
(Playwright) and exposes them as an **OpenAI-compatible API**
(`/v1/chat/completions`, streaming included), so tools like
[OpenCode](https://opencode.ai) can use them as if they were regular model providers.

## Status

🚧 Early development. The OpenAI-compatible server works with a built-in `echo`
test model; the ChatGPT adapter is next.

## Requirements

- [Node.js](https://nodejs.org) 24 or newer (Windows, macOS and Linux are supported)

## Quick start

```sh
git clone https://github.com/CantarinoG/Ferryman.git
cd Ferryman
npm install
npm run build
npm start            # or, during development: npm run dev
```

The server listens on `http://127.0.0.1:8642/v1` by default.

```sh
curl http://127.0.0.1:8642/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"echo","messages":[{"role":"user","content":"hello"}]}'
```

### Options

| Flag           | Environment variable | Default     |
| -------------- | -------------------- | ----------- |
| `-H, --host`   | `FERRYMAN_HOST`      | `127.0.0.1` |
| `-p, --port`   | `FERRYMAN_PORT`      | `8642`      |

Run `npm start -- --help` for the full list.

## Using with OpenCode

Add a `ferryman` provider to your OpenCode config — either the global one
(`~/.config/opencode/opencode.json`; on Windows `%USERPROFILE%\.config\opencode\opencode.json`)
or an `opencode.json` in your project. See [`examples/opencode.json`](examples/opencode.json):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ferryman": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ferryman",
      "options": { "baseURL": "http://127.0.0.1:8642/v1" },
      "models": {
        "echo": { "name": "Echo (test)" }
      }
    }
  }
}
```

Then, with Ferryman running:

```sh
opencode run -m ferryman/echo "hello"
```

or pick **Ferryman → Echo (test)** with `/models` inside OpenCode.

> **`Model unavailable: ferryman/echo`?** OpenCode runs a background service that
> caches its config. After editing `opencode.json`, run `opencode service restart`.
> Also make sure Ferryman is running (`npm start`).

## Development

```sh
npm run dev        # run from source with auto-reload
npm test           # run the test suite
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
  Provider adapter (one per chat website)
        │  Playwright, persistent logged-in browser profile
        ▼
  Web chat UI
```

## Disclaimer

Automating consumer chat websites may violate their Terms of Service and can break
whenever the site's UI changes. Use at your own risk and only with accounts you own.
