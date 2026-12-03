import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChatGPTStreamParser, type ParseResult } from "../src/providers/chatgpt/stream-parser.js";

/** Synthetic lines shaped like chatgpt.com's conversation NDJSON stream. */
const content = (revision: number, fallbackMarkdown: string | undefined, status = "streaming", messageId = "m1") =>
  JSON.stringify({
    version: 2,
    type: "content",
    messageId,
    revision,
    mode: revision === 1 ? "replace" : "append",
    markdown: "",
    ...(fallbackMarkdown === undefined ? {} : { dil: { fallbackMarkdown } }),
    status,
  });

const run = (lines: string[]) => {
  const parser = new ChatGPTStreamParser();
  const results: ParseResult[] = lines.flatMap((l) => parser.push(l));
  results.push(...parser.end());
  const text = results.filter((r) => r.type === "text").map((r) => (r as { text: string }).text);
  return { parser, results, text };
};

describe("ChatGPTStreamParser", () => {
  it("streams stable text and flushes the rest on completion", () => {
    const { text, results } = run([
      JSON.stringify({ version: 2, type: "control", detail: { kind: "started" } }),
      content(1, "1, 2"),
      content(2, "1, 2, 3, 4"),
      content(3, "1, 2, 3, 4, 5"),
      content(4, undefined, "complete"),
      JSON.stringify({ version: 2, type: "end" }),
    ]);
    assert.deepEqual(text, ["1, 2", ", 3, 4", ", 5"]);
    assert.equal(results.filter((r) => r.type === "done").length, 1);
  });

  it("does not emit early snapshots that later change", () => {
    const { text } = run([
      content(1, "\\- First item"),
      content(2, "- First item.\n- Second item.\n\n\n\n```python\nprint\n```\n\n"),
      content(3, '- First item.\n- Second item.\n\n\n\n```python\nprint("hi")\n```\n\n'),
      content(4, undefined, "complete"),
    ]);
    assert.equal(text.join(""), '- First item.\n- Second item.\n\n\n\n```python\nprint("hi")\n```');
    assert.ok(!text.join("").includes("\\-"));
  });

  it("removes needless Markdown escapes, even when split across updates", () => {
    const { text } = run([content(1, "The output is\\"), content(2, "The output is\\: `a\\.b`"), content(3, "The output is\\: `a\\.b`\\.", "complete")]);
    assert.equal(text.join(""), "The output is: `a\\.b`.");
  });

  it("supports plain markdown replace/append lines", () => {
    const line = (mode: string, markdown: string, status = "streaming") =>
      JSON.stringify({ type: "content", messageId: "m1", mode, markdown, status });
    const { text } = run([line("replace", "Hello"), line("append", " world"), line("append", "!", "complete")]);
    assert.equal(text.join(""), "Hello world!");
  });

  it("ignores content from other messages", () => {
    const { text } = run([content(1, "Answer"), content(1, "Something else", "streaming", "m2"), content(2, "Answer.", "complete")]);
    assert.equal(text.join(""), "Answer.");
  });

  it("ignores malformed lines and finishes on stream end", () => {
    const { text, results } = run(["not json", "42", content(1, "Partial"), content(2, "Partial reply")]);
    assert.equal(text.join(""), "Partial reply");
    assert.equal(results.at(-1)?.type, "done");
  });

  it("reports failed terminal control lines with their error code", () => {
    const control = (detail: object) => JSON.stringify({ version: 2, type: "control", detail: { kind: "terminal-received", ...detail } });
    const tooLarge = run([control({ terminalKind: "failed", upstreamErrorCode: "input_too_large", failureReason: "server_upstream_stream" })]);
    assert.deepEqual(tooLarge.results[0], {
      type: "error",
      code: "input_too_large",
      message: "The prompt is too long for chatgpt.com (input_too_large).",
    });
    assert.equal(tooLarge.results.length, 1, "nothing after the error");

    const tooLong = run([
      JSON.stringify({ type: "diagnostic", kind: "source_submission_unavailable", payload: '{"status":413}' }),
      JSON.stringify({ type: "control", detail: { kind: "failed", upstreamHttpStatus: 413, upstreamErrorCode: "message_length_exceeds_limit", failureReason: "server_upstream_response_status" } }),
    ]);
    assert.deepEqual(tooLong.results[0], {
      type: "error",
      code: "input_too_large",
      message: "The prompt is too long for chatgpt.com (message_length_exceeds_limit).",
    });

    const other = run([control({ terminalKind: "failed", upstreamErrorCode: "rate_limited" })]);
    assert.deepEqual(other.results[0], { type: "error", code: "rate_limited", message: "chatgpt.com failed to reply (failed, rate_limited)." });

    const ok = run([content(1, "Hi"), control({ terminalKind: "complete" }), content(2, "Hi there", "complete")]);
    assert.equal(ok.text.join(""), "Hi there");
  });

  it("treats a stream without any text as an error", () => {
    const { results } = run([JSON.stringify({ type: "end" })]);
    assert.deepEqual(results, [{ type: "error", code: "empty_reply", message: "chatgpt.com returned an empty reply." }]);
  });

  it("reports error lines", () => {
    const { results } = run([JSON.stringify({ type: "error", error: "Too many requests" })]);
    assert.deepEqual(results[0], { type: "error", message: "ChatGPT returned an error: Too many requests" });
  });
});
