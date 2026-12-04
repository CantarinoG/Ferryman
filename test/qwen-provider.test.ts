import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { qwenMode } from "../src/providers/qwen/provider.js";

describe("qwenMode", () => {
  it("maps OpenCode's reasoning effort to chat.qwen.ai's modes", () => {
    assert.equal(qwenMode("low"), "Fast");
    assert.equal(qwenMode("minimal"), "Fast");
    assert.equal(qwenMode("medium"), "Auto");
    assert.equal(qwenMode("high"), "Thinking");
    assert.equal(qwenMode("xhigh"), "Thinking");
  });

  it("thinks by default and for unknown values", () => {
    assert.equal(qwenMode(undefined), "Thinking");
    assert.equal(qwenMode("HIGH"), "Thinking");
    assert.equal(qwenMode("whatever"), "Thinking");
  });
});
