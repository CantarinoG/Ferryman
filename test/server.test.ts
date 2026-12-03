import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EchoProvider } from "../src/providers/echo.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server.js";

const app = createApp(new ProviderRegistry().register(new EchoProvider(0)));

const post = (body: unknown) =>
  app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** Parse an SSE body into its `data:` payloads. */
const sseData = (text: string) =>
  text
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n"))
    .filter(Boolean);

describe("GET /v1/models", () => {
  it("lists registered models", async () => {
    const res = await app.request("/v1/models");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { object: string; data: Array<{ id: string }> };
    assert.equal(body.object, "list");
    assert.deepEqual(body.data.map((m) => m.id), ["echo"]);
  });
});

describe("POST /v1/chat/completions", () => {
  it("returns a full completion when not streaming", async () => {
    const res = await post({
      model: "echo",
      messages: [
        { role: "system", content: "ignored" },
        { role: "user", content: [{ type: "text", text: "hello there" }] },
      ],
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      object: string;
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
      usage: { total_tokens: number };
    };
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0]?.message.role, "assistant");
    assert.equal(body.choices[0]?.message.content, "Echo: hello there");
    assert.equal(body.choices[0]?.finish_reason, "stop");
    assert.ok(body.usage.total_tokens > 0);
  });

  it("streams chunks over SSE ending with [DONE]", async () => {
    const res = await post({
      model: "echo",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi you" }],
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);

    const data = sseData(await res.text());
    assert.equal(data.at(-1), "[DONE]");
    const chunks = data.slice(0, -1).map((d) => JSON.parse(d) as {
      object: string;
      choices: Array<{ delta: { role?: string; content?: string }; finish_reason: string | null }>;
      usage?: unknown;
    });

    assert.ok(chunks.every((c) => c.object === "chat.completion.chunk"));
    assert.equal(chunks[0]?.choices[0]?.delta.role, "assistant");
    const text = chunks.flatMap((c) => c.choices).map((c) => c.delta.content ?? "").join("");
    assert.equal(text, "Echo: hi you");
    assert.ok(chunks.some((c) => c.choices[0]?.finish_reason === "stop"));
    assert.ok(chunks.at(-1)?.usage, "last chunk carries usage when include_usage is set");
  });

  it("404s with model_not_found for unknown models", async () => {
    const res = await post({ model: "nope", messages: [{ role: "user", content: "x" }] });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, "model_not_found");
  });

  it("400s on invalid JSON", async () => {
    const res = await post("{oops");
    assert.equal(res.status, 400);
  });

  it("400s when messages are missing", async () => {
    const res = await post({ model: "echo" });
    assert.equal(res.status, 400);
  });
});
