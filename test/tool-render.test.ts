import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderTool, schemaType } from "../src/tools/render.js";

describe("schemaType", () => {
  it("renders primitives, enums, arrays, unions and objects", () => {
    assert.equal(schemaType({ type: "string" }), "string");
    assert.equal(schemaType({ type: "integer" }), "integer");
    assert.equal(schemaType({ type: "string", enum: ["a", "b"] }), '"a" | "b"');
    assert.equal(schemaType({ type: "array", items: { type: "string" } }), "string[]");
    assert.equal(schemaType({ type: "array", items: { enum: [1, 2] } }), "(1 | 2)[]");
    assert.equal(schemaType({ type: ["string", "null"] }), "string | null");
    assert.equal(schemaType({ anyOf: [{ type: "string" }, { type: "number" }] }), "string | number");
    assert.equal(
      schemaType({ type: "object", properties: { a: { type: "string" }, b: { type: "boolean" } }, required: ["a"] }),
      "{ a: string, b?: boolean }",
    );
    assert.equal(schemaType(undefined), "any");
  });
});

describe("renderTool", () => {
  it("renders name, description and arguments with optionality and constraints", () => {
    const text = renderTool({
      type: "function",
      function: {
        name: "read",
        description: "Read a file.\nReturns its contents.",
        parameters: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Absolute\n  path to the file" },
            offset: { type: "integer", minimum: 0, description: "Line to start at" },
            mode: { type: "string", enum: ["text", "binary"], default: "text" },
          },
          required: ["filePath"],
        },
      },
    });
    assert.equal(
      text,
      [
        "### read",
        "Read a file.\nReturns its contents.",
        "Arguments:",
        "- filePath: string — Absolute path to the file",
        "- offset?: integer (>= 0) — Line to start at",
        '- mode?: "text" | "binary" (default "text")',
      ].join("\n"),
    );
  });

  it("handles tools without parameters", () => {
    assert.equal(renderTool({ type: "function", function: { name: "now" } }), "### now\nArguments: none");
  });
});
