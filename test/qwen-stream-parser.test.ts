import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { QwenStreamParser } from "../src/providers/qwen/stream-parser.js";
import { INPUT_TOO_LARGE, type ParseResult } from "../src/providers/web-chat.js";

const run = (lines: string[], close = false) => {
  const parser = new QwenStreamParser();
  const results: ParseResult[] = lines.flatMap((l) => parser.push(l));
  if (close) results.push(...parser.end());
  return { parser, results, text: results.flatMap((r) => (r.type === "text" ? [r.text] : [])).join("") };
};
const created = (id: string, index: string) => `data: ${JSON.stringify({ "response.created": { response_id: id, response_index: index } })}`;
const delta = (id: string, content: string, phase = "answer", status = "typing") =>
  `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content, phase, status } }], response_id: id })}`;

describe("QwenStreamParser", () => {
  it("follows response 0 of a real two-reply chat.qwen.ai stream", () => {
    const lines = readFileSync(new URL("./fixtures/qwen-stream.txt", import.meta.url), "utf8").split("\n").filter(Boolean);
    const { parser, results, text } = run(lines);
    assert.equal(text, '- Apple\n- Banana\n- Orange\n\n```javascript\nconsole.log("hi");\n```');
    assert.deepEqual(results.at(-1), { type: "done" });
    assert.equal(parser.done, true);
  });

  it("streams the followed reply's thinking summary as reasoning", () => {
    const lines = readFileSync(new URL("./fixtures/qwen-stream.txt", import.meta.url), "utf8").split("\n").filter(Boolean);
    const reasoning = run(lines).results.flatMap((r) => (r.type === "reasoning" ? [r.text] : [])).join("");
    assert.equal(
      reasoning,
      "**I am analyzing the user's request to generate a specific list of fruits.**\n\n" +
        "I recognize the need to format the output as a markdown list containing three items.\n" +
        "I am preparing to append a fenced code block to the response as instructed.\n" +
        "I will ensure the final output adheres strictly to these formatting requirements.",
    );
  });

  it("sends only what's new as the thinking snapshot grows", () => {
    const thinking = (id: string, titles: string[], thoughts: string[]) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content: "", phase: "thinking_summary", status: "typing", extra: { summary_title: { content: titles }, summary_thought: { content: thoughts } } } }], response_id: id })}`;
    const { results } = run([
      created("A", "0"),
      thinking("A", ["Step one"], ["Look"]),
      thinking("A", ["Step one"], ["Look"]),
      thinking("A", ["Step one"], ["Look closer"]),
      thinking("B", ["Other"], ["ignored"]),
      thinking("A", ["Step one", "Step two"], ["Look closer", "Decide"]),
      delta("A", "Hi", "answer", "finished"),
    ]);
    assert.deepEqual(results.filter((r) => r.type === "reasoning"), [
      { type: "reasoning", text: "**Step one**\n\nLook" },
      { type: "reasoning", text: " closer" },
      { type: "reasoning", text: "\n\n**Step two**\n\nDecide" },
    ]);
  });

  it("finishes on the followed reply's finished status, ignoring the other reply", () => {
    const { results } = run([
      created("B", "1"), created("A", "0"),
      delta("A", "", "thinking_summary"),
      delta("B", "other reply"),
      delta("A", "Hi"),
      delta("B", "", "answer", "finished"),
      delta("A", " there", "answer", "finished"),
      delta("A", "late"),
    ]);
    assert.deepEqual(results, [{ type: "text", text: "Hi" }, { type: "text", text: " there" }, { type: "done" }]);
  });

  it("follows the first reply to answer when no response.created was seen", () => {
    const { text } = run([delta("X", "one"), delta("Y", "two"), delta("X", "!")], true);
    assert.equal(text, "one!");
  });

  it("reports empty replies and errors, recognizing too-long prompts", () => {
    assert.equal(run([delta("A", "", "answer", "finished")]).results[0]?.type === "error", true);
    const tooLong = run([`data: ${JSON.stringify({ error: { code: "bad_request", details: "Input length exceeds the maximum context" } })}`]).results[0];
    assert.equal(tooLong?.type === "error" && tooLong.code, INPUT_TOO_LARGE);
    const plain = run([JSON.stringify({ success: false, data: { code: "RateLimited", details: "Too many requests" } })]).results[0];
    assert.match(plain?.type === "error" ? plain.message : "", /Too many requests/);
  });
});
