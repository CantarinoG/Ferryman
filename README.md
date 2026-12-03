# Ferryman

> Carries your prompts across to the other side.

Ferryman is a bridge that drives LLM **web chat interfaces** through a real browser
([Camoufox](https://camoufox.com), an anti-detect Firefox, controlled by Playwright) and exposes them as an **OpenAI-compatible API**
(`/v1/chat/completions`, streaming included), so tools like
[OpenCode](https://opencode.ai) can use them as if they were regular model providers.

## Status

🚧 Early development. The OpenAI-compatible server works with a built-in `echo`
test model; the ChatGPT adapter is next.

## Requirements

- [Node.js](https://nodejs.org) 24 or newer (Windows, macOS and Linux are supported)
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
  -d '{"model":"echo","messages":[{"role":"user","content":"hello"}]}'
```

### Options

| Flag           | Environment variable | Default     |
| -------------- | -------------------- | ----------- |
| `-H, --host`   | `FERRYMAN_HOST`      | `127.0.0.1` |
| `-p, --port`   | `FERRYMAN_PORT`      | `8642`      |
| `--headed`     | `FERRYMAN_HEADED=1`  | headless    |

The browser runs headless and only starts when a model that needs it is used;
`--headed` shows its window, which is handy for debugging.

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
  Provider adapter (one per chat website)
        │  Playwright + headless Camoufox, fresh browser context per request
        ▼
  Web chat UI
```

## Disclaimer

Automating consumer chat websites may violate their Terms of Service and can break
whenever the site's UI changes. Use at your own risk and only with accounts you own.
