import { messageText, type ChatMessage } from "../openai/types.js";

/**
 * Chat websites take a single message per turn, while OpenAI clients send the
 * whole conversation every time. This flattens a message list into one prompt.
 *
 * - A lone user message is sent as-is.
 * - Otherwise system/developer messages become an instructions block and the
 *   rest becomes a labeled transcript ending with a cue to answer the last turn.
 *
 * Tool calls and results are rendered as plain text for now.
 */
export function toPrompt(messages: ChatMessage[]): string {
  const instructions = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => messageText(m).trim())
    .filter(Boolean);
  const turns = messages.filter((m) => m.role !== "system" && m.role !== "developer");

  const only = turns[0];
  if (instructions.length === 0 && turns.length === 1 && only?.role === "user") {
    return messageText(only).trim();
  }

  const sections: string[] = [];
  if (instructions.length > 0) {
    sections.push(`<instructions>\n${instructions.join("\n\n")}\n</instructions>`);
  }
  if (turns.length > 0) {
    sections.push(`<conversation>\n${turns.map(renderTurn).join("\n\n")}\n</conversation>`);
  }
  sections.push("Reply as the assistant to the conversation above. Write only the reply itself, without a role label.");
  return sections.join("\n\n");
}

function renderTurn(message: ChatMessage): string {
  const text = messageText(message).trim();
  switch (message.role) {
    case "user":
      return `User: ${text}`;
    case "assistant": {
      const calls = (message.tool_calls ?? []).map(
        (c) => `[called tool ${c.function.name} with ${c.function.arguments || "{}"}]`,
      );
      return `Assistant: ${[text, ...calls].filter(Boolean).join("\n")}`;
    }
    case "tool":
      return `Tool result${message.tool_call_id ? ` (${message.tool_call_id})` : ""}: ${text}`;
    default:
      return `${message.role}: ${text}`;
  }
}
