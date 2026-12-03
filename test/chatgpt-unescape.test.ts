import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unescapeMarkdown } from "../src/providers/chatgpt/unescape.js";

describe("unescapeMarkdown", () => {
  it("removes needless escapes seen from chatgpt.com", () => {
    assert.equal(unescapeMarkdown("The output of `cat hello.txt` is\\:"), "The output of `cat hello.txt` is:");
    assert.equal(unescapeMarkdown("preserving the existing `hi`\\."), "preserving the existing `hi`.");
    assert.equal(unescapeMarkdown("Wow\\! (really\\?) a\\-b x\\#1"), "Wow! (really?) a-b x#1");
  });

  it("keeps escapes that change rendering", () => {
    assert.equal(unescapeMarkdown("\\*not bold\\* \\_x\\_ \\[link\\] \\`tick\\` C:\\\\dir"), "\\*not bold\\* \\_x\\_ \\[link\\] \\`tick\\` C:\\\\dir");
    assert.equal(unescapeMarkdown("\\- not a list\n  \\# not a heading\n\\+ nope"), "\\- not a list\n  \\# not a heading\n\\+ nope");
  });

  it("never touches code spans or fenced blocks", () => {
    const text = "Use `a\\.b` here\\.\n```js\nconst re = /\\./;\n```\nafter\\.\n~~~\nx\\:\n~~~";
    assert.equal(unescapeMarkdown(text), "Use `a\\.b` here.\n```js\nconst re = /\\./;\n```\nafter.\n~~~\nx\\:\n~~~");
  });

  it("handles a trailing lone backslash and unclosed backticks", () => {
    assert.equal(unescapeMarkdown("partial \\"), "partial \\");
    assert.equal(unescapeMarkdown("odd ` tick\\."), "odd ` tick.");
  });
});
