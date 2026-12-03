import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { INPUT_TOO_LARGE, type ParseResult } from "../src/providers/web-chat.js";
import { ZaiStreamParser } from "../src/providers/zai/stream-parser.js";

const run = (lines: string[], close = false) => {
  const parser = new ZaiStreamParser();
  const results: ParseResult[] = lines.flatMap((l) => parser.push(l));
  if (close) results.push(...parser.end());
  return { parser, results, text: results.flatMap((r) => (r.type === "text" ? [r.text] : [])).join("") };
};
const event = (data: object) => `data: ${JSON.stringify({ type: "chat:completion", data })}`;

describe("ZaiStreamParser", () => {
  it("parses a real chat.z.ai stream: answer only, thinking skipped", () => {
    const lines = readFileSync(new URL("./fixtures/zai-stream.txt", import.meta.url), "utf8").split("\n").filter(Boolean);
    const { parser, results, text } = run(lines);
    assert.equal(text, '- Apple\n- Banana\n- Cherry\n\nHere is a `code span` example.\n\n```js\nconsole.log("hi");\n```');
    assert.deepEqual(results.at(-1), { type: "done" });
    assert.equal(parser.done, true);
  });

  it("ignores events after done and lines that aren't data", () => {
    const { results } = run([": keep-alive", event({ delta_content: "Hi", phase: "answer" }), event({ phase: "done", done: true }), event({ delta_content: "late", phase: "answer" })]);
    assert.deepEqual(results, [{ type: "text", text: "Hi" }, { type: "done" }]);
  });

  it("finishes when the stream closes without a done event", () => {
    const { results } = run([event({ delta_content: "Hi", phase: "answer" })], true);
    assert.deepEqual(results.at(-1), { type: "done" });
  });

  it("reports an empty reply as an error", () => {
    const { results } = run([event({ delta_content: "hmm", phase: "thinking" }), event({ phase: "done", done: true })]);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.type === "error" && results[0]!.code, "empty_reply");
  });

  it("reports errors, recognizing too-long prompts", () => {
    const tooLong = run([event({ error: { detail: "The prompt is too long for this model." } })]).results[0];
    assert.equal(tooLong?.type === "error" && tooLong.code, INPUT_TOO_LARGE);
    const other = run([`data: ${JSON.stringify({ error: "rate limited" })}`]).results[0];
    assert.equal(other?.type, "error");
    assert.equal(other?.type === "error" && other.code, undefined);
    assert.match(other?.type === "error" ? other.message : "", /rate limited/);
  });
});
