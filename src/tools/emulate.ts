import { randomBytes } from "node:crypto";
import type { FinishReason, ToolDefinition } from "../openai/types.js";
import type { ProviderEvent } from "../providers/types.js";
import { fence, TOOL_CALL_TAG } from "./protocol.js";
import { ToolCallStreamParser, type ToolStreamEvent } from "./stream-parser.js";

const newCallId = () => `call_${randomBytes(12).toString("hex")}`;

/**
 * Adds tool calling to a text-only provider: the model is told (via the
 * prompt) to write `tool_call` blocks, and this turns those blocks in its
 * streamed text into real tool_call events. Unusable blocks are passed on as
 * text with a note, so neither the user nor the model silently loses them.
 */
export async function* emulateToolCalls(
  events: AsyncIterable<ProviderEvent>,
  tools: ToolDefinition[],
): AsyncGenerator<ProviderEvent> {
  const parser = new ToolCallStreamParser(new Set(tools.map((t) => t.function.name)));
  let calls = 0;
  let finish: FinishReason = "stop";

  function* convert(parsed: ToolStreamEvent[]): Generator<ProviderEvent> {
    for (const e of parsed) {
      if (e.type === "text") {
        yield e;
      } else if (e.type === "tool_call") {
        calls++;
        yield { type: "tool_call", id: newCallId(), name: e.name, arguments: e.arguments };
      } else {
        yield { type: "text", text: `\n\n${fence(TOOL_CALL_TAG, e.raw)}\n\n(Ferryman ignored this tool call: ${e.reason}.)\n\n` };
      }
    }
  }

  for await (const event of events) {
    if (event.type === "text") yield* convert(parser.push(event.text));
    else if (event.type === "finish") finish = event.reason;
    else yield event;
  }
  yield* convert(parser.end());
  yield { type: "finish", reason: calls > 0 ? "tool_calls" : finish };
}
