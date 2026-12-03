import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseToolCall, ToolCallStreamParser, type ToolStreamEvent } from "../src/tools/stream-parser.js";

const TOOLS = new Set(["read", "write"]);

/** Feed `text` in chunks of `size` characters and merge adjacent text events. */
function run(text: string, size = Infinity): ToolStreamEvent[] {
  const parser = new ToolCallStreamParser(TOOLS);
  const events: ToolStreamEvent[] = [];
  for (let i = 0; i < text.length; i += Math.min(size, text.length)) events.push(...parser.push(text.slice(i, i + size)));
  events.push(...parser.end());
  return events.reduce<ToolStreamEvent[]>((acc, e) => {
    const last = acc.at(-1);
    if (e.type === "text" && last?.type === "text") last.text += e.text;
    else acc.push({ ...e });
    return acc;
  }, []);
}

const REPLY = [
  "I'll read the file first.",
  "",
  "```tool_call",
  '{"name": "read", "arguments": {"filePath": "/tmp/a.txt"}}',
  "```",
  "",
  "",
  "",
  "```tool_call",
  '{"name":"write","arguments":{"filePath":"/tmp/b.txt","content":"x\\n```y```"}}',
  "```",
  "",
].join("\n");

describe("ToolCallStreamParser", () => {
  for (const size of [Infinity, 1, 3, 7]) {
    it(`extracts text and calls regardless of chunking (chunk size ${size})`, () => {
      assert.deepEqual(run(REPLY, size), [
        { type: "text", text: "I'll read the file first." },
        { type: "tool_call", name: "read", arguments: '{"filePath":"/tmp/a.txt"}' },
        { type: "tool_call", name: "write", arguments: '{"filePath":"/tmp/b.txt","content":"x\\n```y```"}' },
      ]);
    });
  }

  it("streams plain text immediately but holds possible fence starts", () => {
    const parser = new ToolCallStreamParser(TOOLS);
    assert.deepEqual(parser.push("Hello wor"), [{ type: "text", text: "Hello wor" }]);
    assert.deepEqual(parser.push("ld\n``"), [{ type: "text", text: "ld" }]);
    assert.deepEqual(parser.push("`python\nprint(1)\n```\n"), [{ type: "text", text: "\n```python\nprint(1)\n```" }]);
  });

  it("leaves other code blocks alone", () => {
    const text = "Example:\n```json\n{\"name\":\"read\"}\n```\nDone.";
    assert.deepEqual(run(text, 2), [{ type: "text", text }]);
  });

  it("accepts a block missing its closing fence at the end", () => {
    assert.deepEqual(run('```tool_call\n{"name":"read","arguments":{"filePath":"x"}}'), [
      { type: "tool_call", name: "read", arguments: '{"filePath":"x"}' },
    ]);
  });

  it("supports longer fences and indented openers", () => {
    assert.deepEqual(run('  ````tool_call\n{"name":"read","arguments":{}}\n````\n'), [
      { type: "tool_call", name: "read", arguments: "{}" },
    ]);
  });

  it("reports invalid calls instead of dropping them", () => {
    const [event] = run('```tool_call\n{"name": "delete", "arguments": {}}\n```');
    assert.deepEqual(event, { type: "invalid_tool_call", raw: '{"name": "delete", "arguments": {}}', reason: 'unknown tool "delete"' });
  });
});

describe("parseToolCall", () => {
  it("repairs common JSON slips and alternative field names", () => {
    assert.deepEqual(parseToolCall('{"name":"read","arguments":{"filePath":"a",},}', TOOLS), { name: "read", arguments: '{"filePath":"a"}' });
    assert.deepEqual(parseToolCall("{\u201Cname\u201D:\u201Cread\u201D,\u201Cparameters\u201D:{}}", TOOLS), { name: "read", arguments: "{}" });
    assert.deepEqual(parseToolCall('{"name":"read","arguments":"{\\"filePath\\":\\"a\\"}"}', TOOLS), { name: "read", arguments: '{"filePath":"a"}' });
    assert.deepEqual(parseToolCall('{"name":"read"}', TOOLS), { name: "read", arguments: "{}" });
  });

  it("rejects what it can't use", () => {
    assert.match((parseToolCall("not json", TOOLS) as { error: string }).error, /invalid JSON/);
    assert.deepEqual(parseToolCall("[1]", TOOLS), { error: "expected a JSON object" });
    assert.deepEqual(parseToolCall('{"arguments":{}}', TOOLS), { error: 'missing "name"' });
    assert.deepEqual(parseToolCall('{"name":"read","arguments":[1]}', TOOLS), { error: '"arguments" must be an object' });
  });
});
