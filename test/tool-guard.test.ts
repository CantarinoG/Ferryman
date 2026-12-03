import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderEvent } from "../src/providers/types.js";
import { looksLikeToolRefusal, retryRefusals } from "../src/tools/guard.js";

describe("looksLikeToolRefusal", () => {
  it("flags refusals and faked completions seen from ChatGPT", () => {
    for (const reply of [
      "I couldn't access the file-writing tool, so `hello.txt` has not been created.",
      "I’m unable to invoke the bridge’s file-writing tool through this chat interface.",
      "I can't create the local file directly with the currently available tools.",
      "Created `hello.txt` containing `hi`.",
      "(Done) Created `hello.txt` containing `hi`\\.",
      "I've updated the config.",
    ]) {
      assert.equal(looksLikeToolRefusal(reply), true, reply);
    }
  });

  it("leaves ordinary answers alone", () => {
    for (const reply of [
      "A ferryman carries people across a river.",
      "Sure! Which file should I edit?",
      "You can't divide by zero in JavaScript without getting Infinity.",
      "",
      `I can't ${"really ".repeat(100)}read files.`,
    ]) {
      assert.equal(looksLikeToolRefusal(reply), false, reply);
    }
  });
});

describe("retryRefusals", () => {
  const replies = (...scripts: ProviderEvent[][]) => {
    let i = 0;
    return {
      calls: () => i,
      attempt: async function* () {
        const script = scripts[Math.min(i++, scripts.length - 1)]!;
        yield* script;
      },
    };
  };
  const collect = async (gen: AsyncIterable<ProviderEvent>) => {
    const out: ProviderEvent[] = [];
    for await (const e of gen) out.push(e);
    return out;
  };
  const refusal: ProviderEvent[] = [{ type: "text", text: "I can't access files." }, { type: "finish", reason: "stop" }];
  const call: ProviderEvent[] = [
    { type: "text", text: "Writing it." },
    { type: "tool_call", id: "c1", name: "write", arguments: "{}" },
    { type: "finish", reason: "tool_calls" },
  ];

  it("retries a refusal and returns the successful attempt only", async () => {
    const r = replies(refusal, call);
    const retries: number[] = [];
    const out = await collect(retryRefusals(r.attempt, { maxAttempts: 3, onRetry: (_t, n) => retries.push(n) }));
    assert.deepEqual(out, call);
    assert.equal(r.calls(), 2);
    assert.deepEqual(retries, [2]);
  });

  it("gives up after maxAttempts and returns the last reply", async () => {
    const r = replies(refusal);
    assert.deepEqual(await collect(retryRefusals(r.attempt, { maxAttempts: 3 })), refusal);
    assert.equal(r.calls(), 3);
  });

  it("does not retry ordinary answers", async () => {
    const answer: ProviderEvent[] = [{ type: "text", text: "Paris." }, { type: "finish", reason: "stop" }];
    const r = replies(answer);
    assert.deepEqual(await collect(retryRefusals(r.attempt, { maxAttempts: 3 })), answer);
    assert.equal(r.calls(), 1);
  });

  it("streams long replies without waiting for the end", async () => {
    const long = "x".repeat(500);
    let released = false;
    const attempt = async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text", text: long };
      released = true;
      yield { type: "finish", reason: "stop" };
    };
    const gen = retryRefusals(attempt, { maxAttempts: 3 });
    const first = await gen.next();
    assert.deepEqual(first.value, { type: "text", text: long });
    assert.equal(released, false, "first chunk delivered before the reply finished");
  });
});
