# Ferryman

> Carries your prompts across to the other side.

Ferryman is a bridge that drives LLM **web chat interfaces** through a real browser
(Playwright) and exposes them as an **OpenAI-compatible API**
(`/v1/chat/completions`, streaming included), so tools like
[OpenCode](https://opencode.ai) can use them as if they were regular model providers.

## Status

🚧 Early development.

## Planned architecture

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
