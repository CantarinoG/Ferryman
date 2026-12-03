import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toPrompt } from "../src/prompt/transcript.js";

describe("toPrompt", () => {
  it("sends a lone user message as-is", () => {
    assert.equal(toPrompt([{ role: "user", content: "  hello  " }]), "hello");
    assert.equal(toPrompt([{ role: "user", content: [{ type: "text", text: "hi" }] }]), "hi");
  });

  it("puts system/developer messages in an instructions block", () => {
    const prompt = toPrompt([
      { role: "system", content: "Be terse." },
      { role: "developer", content: "Use English." },
      { role: "user", content: "hello" },
    ]);
    assert.equal(
      prompt,
      "<instructions>\nBe terse.\n\nUse English.\n</instructions>\n\n" +
        "<conversation>\nUser: hello\n</conversation>\n\n" +
        "Reply as the assistant to the conversation above. Write only the reply itself, without a role label.",
    );
  });

  it("renders multi-turn history including tool calls and results", () => {
    const prompt = toPrompt([
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"."}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
      { role: "assistant", content: "There is a.txt." },
      { role: "user", content: "thanks" },
    ]);
    assert.match(prompt, /^<conversation>\n/);
    assert.ok(prompt.includes('Assistant: [called tool ls with {"path":"."}]'));
    assert.ok(prompt.includes("Tool result (c1): a.txt"));
    assert.ok(prompt.includes("Assistant: There is a.txt.\n\nUser: thanks\n</conversation>"));
  });
});
