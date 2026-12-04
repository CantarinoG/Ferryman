import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contextLengthExceeded } from "../src/providers/errors.js";
import { EchoProvider } from "../src/providers/echo.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { Provider } from "../src/providers/types.js";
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

describe("provider errors", () => {
  const failing = (mode: "context" | "generic" | "midstream"): Provider => ({
    id: `fail-${mode}`,
    models: () => [{ id: `fail-${mode}`, ownedBy: "test" }],
    async *chat() {
      if (mode === "midstream") {
        yield { type: "text", text: "partial" };
        throw new Error("connection lost");
      }
      throw mode === "context" ? contextLengthExceeded("the prompt is too long.") : new Error("boom");
    },
  });
  const errApp = createApp(
    new ProviderRegistry().register(failing("context")).register(failing("generic")).register(failing("midstream")),
  );
  const call = (model: string, stream: boolean) =>
    errApp.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "x" }] }),
    });

  for (const stream of [false, true]) {
    it(`maps context overflow to 400 context_length_exceeded (stream: ${stream})`, async () => {
      const res = await call("fail-context", stream);
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string; type: string; message: string } };
      assert.equal(body.error.code, "context_length_exceeded");
      assert.equal(body.error.type, "invalid_request_error");
      assert.match(body.error.message, /maximum context length/);
    });

    it(`maps other early failures to 502 (stream: ${stream})`, async () => {
      const res = await call("fail-generic", stream);
      assert.equal(res.status, 502);
      const body = (await res.json()) as { error: { message: string } };
      assert.match(body.error.message, /fail-generic' failed: boom/);
    });
  }

  it("reports mid-stream failures inside the SSE stream", async () => {
    const res = await call("fail-midstream", true);
    assert.equal(res.status, 200);
    const data = sseData(await res.text());
    assert.equal(data.at(-1), "[DONE]");
    assert.ok(data.some((d) => d.includes('"content":"partial"')));
    assert.ok(data.some((d) => d.includes("connection lost")));
  });
});

describe("tool calls", () => {
  let seen: { tools?: unknown; toolChoice?: unknown } = {};
  const caller: Provider = {
    id: "caller",
    models: () => [{ id: "caller", ownedBy: "test" }],
    async *chat({ tools, toolChoice }) {
      seen = { tools, toolChoice };
      yield { type: "text", text: "Reading both." };
      yield { type: "tool_call", id: "call_a", name: "read", arguments: '{"filePath":"a"}' };
      yield { type: "tool_call", id: "call_b", name: "read", arguments: '{"filePath":"b"}' };
      yield { type: "finish", reason: "tool_calls" };
    },
  };
  const toolApp = createApp(new ProviderRegistry().register(caller));
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
  const call = (stream: boolean, extra: object = {}) =>
    toolApp.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "caller", stream, tools, messages: [{ role: "user", content: "x" }], ...extra }),
    });

  it("passes tools and a normalized tool_choice to the provider", async () => {
    await call(false, { tool_choice: { type: "function", function: { name: "read" } } });
    assert.deepEqual(seen, { tools, toolChoice: { name: "read" } });
    await call(false);
    assert.equal(seen.toolChoice, "auto");
  });

  it("returns message.tool_calls when not streaming", async () => {
    const body = (await (await call(false)).json()) as {
      choices: Array<{ message: { content: string | null; tool_calls: unknown[] }; finish_reason: string }>;
    };
    const choice = body.choices[0]!;
    assert.equal(choice.finish_reason, "tool_calls");
    assert.equal(choice.message.content, "Reading both.");
    assert.deepEqual(choice.message.tool_calls, [
      { id: "call_a", type: "function", function: { name: "read", arguments: '{"filePath":"a"}' } },
      { id: "call_b", type: "function", function: { name: "read", arguments: '{"filePath":"b"}' } },
    ]);
  });

  it("streams indexed tool_calls deltas and finishes with tool_calls", async () => {
    const chunks = sseData(await (await call(true)).text())
      .filter((d) => d !== "[DONE]")
      .map((d) => JSON.parse(d) as { choices: Array<{ delta: { tool_calls?: Array<{ index: number; id: string }> }; finish_reason: string | null }> });
    const calls = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    assert.deepEqual(calls.map((c) => [c.index, c.id]), [[0, "call_a"], [1, "call_b"]]);
    assert.equal(chunks.at(-1)?.choices[0]?.finish_reason, "tool_calls");
  });
});

describe("reasoning", () => {
  const thinker: Provider = {
    id: "thinker",
    models: () => [{ id: "thinker", ownedBy: "test" }],
    async *chat() {
      yield { type: "reasoning", text: "Let me think. " };
      yield { type: "reasoning", text: "Done." };
      yield { type: "text", text: "Answer" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const thinkingApp = createApp(new ProviderRegistry().register(thinker));
  const ask = (stream: boolean) =>
    thinkingApp.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "thinker", stream, messages: [{ role: "user", content: "hi" }] }),
    });

  it("returns message.reasoning_content when not streaming", async () => {
    const body = (await (await ask(false)).json()) as { choices: Array<{ message: { content: string; reasoning_content?: string } }> };
    assert.equal(body.choices[0]!.message.content, "Answer");
    assert.equal(body.choices[0]!.message.reasoning_content, "Let me think. Done.");
  });

  it("streams reasoning_content deltas before the answer", async () => {
    const chunks = sseData(await (await ask(true)).text()).filter((d) => d !== "[DONE]").map((d) => JSON.parse(d));
    const deltas = chunks.map((c) => c.choices[0]?.delta ?? {});
    assert.deepEqual(deltas.filter((d) => d.reasoning_content).map((d) => d.reasoning_content), ["Let me think. ", "Done."]);
    const firstAnswer = deltas.findIndex((d) => d.content);
    assert.ok(firstAnswer > deltas.findLastIndex((d) => d.reasoning_content), "reasoning comes first");
  });
});

describe("reasoning effort", () => {
  const seen: Array<string | undefined> = [];
  const recorder: Provider = {
    id: "recorder",
    models: () => [{ id: "recorder", ownedBy: "test" }],
    async *chat({ reasoningEffort }) {
      seen.push(reasoningEffort);
      yield { type: "text", text: "ok" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const effortApp = createApp(new ProviderRegistry().register(recorder));

  it("passes reasoning_effort to the provider", async () => {
    for (const extra of [{ reasoning_effort: "high" }, {}, { reasoning_effort: 7 }]) {
      await effortApp.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "recorder", messages: [{ role: "user", content: "x" }], ...extra }),
      });
    }
    assert.deepEqual(seen, ["high", undefined, undefined], "only string values are passed on");
  });
});

describe("cancelled requests", () => {
  for (const stream of [true, false]) {
    it(`shuts the provider down even if it emits after the client left (stream: ${stream})`, async () => {
      let finished = false;
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      const late: Provider = {
        id: "late",
        models: () => [{ id: "late", ownedBy: "test" }],
        async *chat({ signal }) {
          started();
          try {
            if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
            yield { type: "text", text: "too late" };
            yield { type: "finish", reason: "stop" };
          } finally {
            finished = true;
          }
        },
      };
      const lateApp = createApp(new ProviderRegistry().register(late));
      const client = new AbortController();
      const pending = Promise.resolve(
        lateApp.request("/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "late", stream, messages: [{ role: "user", content: "x" }] }),
          signal: client.signal,
        }),
      ).catch(() => null);
      await running;
      client.abort();
      await pending;
      for (let i = 0; i < 50 && !finished; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(finished, true, "the provider's generator was closed");
    });
  }
});
