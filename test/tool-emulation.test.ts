import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderEvent } from "../src/providers/types.js";
import { emulateToolCalls } from "../src/tools/emulate.js";

const tools = [{ type: "function" as const, function: { name: "read" } }];

async function collect(chunks: string[]): Promise<ProviderEvent[]> {
  async function* source(): AsyncGenerator<ProviderEvent> {
    for (const text of chunks) yield { type: "text", text };
    yield { type: "finish", reason: "stop" };
  }
  const out: ProviderEvent[] = [];
  for await (const e of emulateToolCalls(source(), tools)) out.push(e);
  return out;
}

describe("emulateToolCalls", () => {
  it("turns tool_call blocks into tool_call events with ids and finishes with tool_calls", async () => {
    const events = await collect(["Let me look.\n\n```tool_", 'call\n{"name":"read","arguments":{"filePath":"a"}}\n```\n']);
    assert.deepEqual(events[0], { type: "text", text: "Let me look." });
    const call = events[1];
    assert.ok(call?.type === "tool_call");
    assert.match(call.id, /^call_[0-9a-f]{24}$/);
    assert.deepEqual({ name: call.name, arguments: call.arguments }, { name: "read", arguments: '{"filePath":"a"}' });
    assert.deepEqual(events.at(-1), { type: "finish", reason: "tool_calls" });
  });

  it("passes reasoning through untouched", async () => {
    async function* source(): AsyncGenerator<ProviderEvent> {
      yield { type: "reasoning", text: "Thinking about ```tool_call blocks." };
      yield { type: "text", text: "Hi." };
      yield { type: "finish", reason: "stop" };
    }
    const out: ProviderEvent[] = [];
    for await (const e of emulateToolCalls(source(), tools)) out.push(e);
    assert.deepEqual(out, [
      { type: "reasoning", text: "Thinking about ```tool_call blocks." },
      { type: "text", text: "Hi." },
      { type: "finish", reason: "stop" },
    ]);
  });

  it("keeps the provider's finish reason when no tool is called", async () => {
    const events = await collect(["Just text."]);
    assert.deepEqual(events, [{ type: "text", text: "Just text." }, { type: "finish", reason: "stop" }]);
  });

  it("passes invalid calls through as text with an explanation", async () => {
    const events = await collect(['```tool_call\n{"name":"rm","arguments":{}}\n```']);
    const text = events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("");
    assert.ok(text.includes('```tool_call\n{"name":"rm","arguments":{}}\n```'));
    assert.ok(text.includes('Ferryman ignored this tool call: unknown tool "rm"'));
    assert.deepEqual(events.at(-1), { type: "finish", reason: "stop" });
  });
});
