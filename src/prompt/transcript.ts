import { messageText, type ChatMessage, type ToolDefinition } from "../openai/types.js";
import { bridgePreamble, toolCallBlock, toolReminder, toolResultBlock, toolsSection, type ToolChoice } from "../tools/protocol.js";

export interface PromptOptions {
  tools?: ToolDefinition[] | undefined;
  toolChoice?: ToolChoice | undefined;
}

/**
 * Chat websites take a single message per turn, while OpenAI clients send the
 * whole conversation every time. This flattens a message list into one prompt.
 *
 * - A lone user message (and no tools) is sent as-is.
 * - Otherwise system/developer messages become an instructions block, tools a
 *   tools block, and the rest a labeled transcript ending with a cue to answer
 *   the last turn. Tool calls and results use the same fenced-block format the
 *   model is asked to reply with.
 */
export function toPrompt(messages: ChatMessage[], options: PromptOptions = {}): string {
  const choice = options.toolChoice ?? "auto";
  const tools = choice === "none" ? [] : (options.tools ?? []);
  const instructions = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => messageText(m).trim())
    .filter(Boolean);
  const turns = messages.filter((m) => m.role !== "system" && m.role !== "developer");

  const only = turns[0];
  if (instructions.length === 0 && tools.length === 0 && turns.length === 1 && only?.role === "user") {
    return messageText(only).trim();
  }

  // Tool results only carry the call id; look up the tool name from the call.
  const toolNames = new Map<string, string>();
  for (const m of turns) for (const call of m.tool_calls ?? []) toolNames.set(call.id, call.function.name);

  const sections: string[] = [];
  if (tools.length > 0) sections.push(bridgePreamble());
  if (instructions.length > 0) {
    sections.push(`<instructions>\n${instructions.join("\n\n")}\n</instructions>`);
  }
  if (tools.length > 0) sections.push(toolsSection(tools));
  if (turns.length > 0) {
    sections.push(`<conversation>\n${turns.map((t) => renderTurn(t, toolNames)).join("\n\n")}\n</conversation>`);
  }
  sections.push("Reply as the assistant to the conversation above. Write only the reply itself, without a role label.");
  if (tools.length > 0) sections.push(toolReminder(choice));
  return sections.join("\n\n");
}

function renderTurn(message: ChatMessage, toolNames: Map<string, string>): string {
  const text = messageText(message).trim();
  switch (message.role) {
    case "user":
      return `User: ${text}`;
    case "assistant": {
      const calls = (message.tool_calls ?? []).map((c) => toolCallBlock(c.function.name, c.function.arguments));
      return `Assistant: ${[text, ...calls].filter(Boolean).join("\n\n")}`;
    }
    case "tool": {
      const id = message.tool_call_id;
      return `Tool result:\n${toolResultBlock(id ? toolNames.get(id) : undefined, id, text)}`;
    }
    default:
      return `${message.role}: ${text}`;
  }
}
