import { TOOL_CALL_TAG } from "./protocol.js";

export type ToolStreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; name: string; arguments: string }
  | { type: "invalid_tool_call"; raw: string; reason: string };

const OPENER = new RegExp(`^\\s*(\`{3,})\\s*${TOOL_CALL_TAG}\\b[^\\n]*$`);

/** Best-effort fixes for almost-JSON written by a model. */
function lenientParse(raw: string): unknown {
  const attempts = [
    raw,
    raw.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'"),
    raw.replace(/[\u201C\u201D]/g, '"').replace(/,\s*([}\]])/g, "$1"),
  ];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Validate a tool-call block body into a name and JSON-encoded arguments. */
export function parseToolCall(
  raw: string,
  toolNames: ReadonlySet<string>,
): { name: string; arguments: string } | { error: string } {
  let data: unknown;
  try {
    data = lenientParse(raw.trim());
  } catch (err) {
    return { error: `invalid JSON (${(err as Error).message})` };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { error: "expected a JSON object" };
  const obj = data as Record<string, unknown>;
  const name = obj.name ?? obj.tool ?? obj.function;
  if (typeof name !== "string" || !name) return { error: 'missing "name"' };
  if (toolNames.size > 0 && !toolNames.has(name)) return { error: `unknown tool "${name}"` };

  let args: unknown = obj.arguments ?? obj.parameters ?? obj.args ?? obj.input ?? {};
  if (typeof args === "string") {
    try {
      args = lenientParse(args);
    } catch {
      return { error: '"arguments" is a string that is not valid JSON' };
    }
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { error: '"arguments" must be an object' };
  return { name, arguments: JSON.stringify(args) };
}

/**
 * Splits a streamed model reply into plain text and tool calls written as
 * fenced `tool_call` blocks. Text is passed through as soon as it can't be the
 * start of a block; block contents are buffered until the closing fence.
 * Leading/trailing whitespace of the reply and around tool calls is dropped.
 */
export class ToolCallStreamParser {
  #buffer = "";
  #block: { fence: string; lines: string[] } | null = null;
  #pendingSpace = "";
  #sawContent = false;

  constructor(private readonly toolNames: ReadonlySet<string>) {}

  push(chunk: string): ToolStreamEvent[] {
    this.#buffer += chunk;
    const out: ToolStreamEvent[] = [];
    let newline: number;
    while ((newline = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      this.#line(line, true, out);
    }
    // A partial line can be released unless it might open (or is inside) a block.
    if (!this.#block && this.#buffer && !this.#buffer.trimStart().startsWith("`") && this.#buffer.trim()) {
      this.#text(this.#buffer, out);
      this.#buffer = "";
    }
    return out;
  }

  end(): ToolStreamEvent[] {
    const out: ToolStreamEvent[] = [];
    if (this.#buffer) {
      const rest = this.#buffer;
      this.#buffer = "";
      this.#line(rest, false, out);
    }
    if (this.#block) {
      // Reply ended without a closing fence: still try to use the call.
      const block = this.#block;
      this.#block = null;
      this.#finishBlock(block.lines.join("\n"), out);
    }
    return out;
  }

  #line(line: string, complete: boolean, out: ToolStreamEvent[]): void {
    if (this.#block) {
      if (line.trim() === this.#block.fence) {
        const body = this.#block.lines.join("\n");
        this.#block = null;
        this.#finishBlock(body, out);
      } else {
        this.#block.lines.push(line);
      }
      return;
    }
    const opener = OPENER.exec(line);
    if (opener?.[1]) {
      this.#block = { fence: opener[1], lines: [] };
      this.#pendingSpace = "";
      return;
    }
    this.#text(complete ? `${line}\n` : line, out);
  }

  #text(text: string, out: ToolStreamEvent[]): void {
    if (!text.trim()) {
      if (this.#sawContent) this.#pendingSpace += text;
      return;
    }
    // Hold trailing whitespace until more text follows, so it's dropped
    // before tool calls and at the end regardless of how chunks were split.
    const content = text.trimEnd();
    const value = this.#pendingSpace + content;
    this.#pendingSpace = text.slice(content.length);
    this.#sawContent = true;
    const last = out.at(-1);
    if (last?.type === "text") last.text += value;
    else out.push({ type: "text", text: value });
  }

  #finishBlock(body: string, out: ToolStreamEvent[]): void {
    const result = parseToolCall(body, this.toolNames);
    if ("error" in result) out.push({ type: "invalid_tool_call", raw: body, reason: result.error });
    else out.push({ type: "tool_call", ...result });
    this.#pendingSpace = "";
  }
}
