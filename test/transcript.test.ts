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

  it("renders tool calls and results as fenced blocks", () => {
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
    assert.ok(prompt.includes('Assistant: ```tool_call\n{"name":"ls","arguments":{"path":"."}}\n```'));
    assert.ok(prompt.includes("Tool result:\n```tool_result name=ls id=c1\na.txt\n```"));
    assert.ok(prompt.includes("Assistant: There is a.txt.\n\nUser: thanks\n</conversation>"));
  });

  it("uses a longer fence when results contain backticks", () => {
    const prompt = toPrompt([
      { role: "user", content: "show" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "cat", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "```js\nx\n```" },
    ]);
    assert.ok(prompt.includes("````tool_result name=cat id=c1\n```js\nx\n```\n````"));
  });
});

const readTool = {
  type: "function" as const,
  function: {
    name: "read",
    description: "Read a file.",
    parameters: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] },
  },
};

describe("toPrompt with tools", () => {
  it("adds a tools section with an example call and a closing reminder", () => {
    const prompt = toPrompt([{ role: "user", content: "open a.txt" }], { tools: [readTool] });
    assert.ok(prompt.startsWith("I'm using you as the model behind my coding agent"), "starts with the bridge preamble");
    assert.ok(prompt.includes('```tool_call\n{"name":"get_note","arguments":{"title":"shopping list"}}\n```'), "worked example");
    assert.ok(prompt.includes('```tool_call\n{"name":"read","arguments":{"filePath":"..."}}\n```'));
    assert.ok(prompt.includes("### read\nRead a file.\nArguments:\n- filePath: string"));
    assert.ok(prompt.indexOf("</tools>") < prompt.indexOf("<conversation>"));
    assert.match(prompt, /never claim you did something without calling the tool/);
    assert.ok(prompt.trimEnd().endsWith("Otherwise reply normally."), "reminder comes last");
  });

  it("honors tool_choice", () => {
    const msgs = [{ role: "user" as const, content: "hi" }];
    assert.equal(toPrompt(msgs, { tools: [readTool], toolChoice: "none" }), "hi");
    assert.match(toPrompt(msgs, { tools: [readTool], toolChoice: "required" }), /You must call at least one tool now/);
    assert.match(toPrompt(msgs, { tools: [readTool], toolChoice: { name: "read" } }), /You must call the tool "read" now/);
  });
});
