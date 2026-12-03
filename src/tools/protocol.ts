import type { ToolDefinition } from "../openai/types.js";
import { renderTools } from "./render.js";

/** Language tag of the fenced blocks the model uses to call tools. */
export const TOOL_CALL_TAG = "tool_call";
/** Language tag of the fenced blocks carrying tool results back to the model. */
export const TOOL_RESULT_TAG = "tool_result";

/** A fenced code block whose fence is longer than any backtick run inside it. */
export function fence(info: string, body: string): string {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${info}\n${body}\n${ticks}`;
}

export const toolCallBlock = (name: string, args: string) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args || "{}");
  } catch {
    parsed = args;
  }
  return fence(TOOL_CALL_TAG, JSON.stringify({ name, arguments: parsed }));
};

export const toolResultBlock = (name: string | undefined, id: string | undefined, content: string) =>
  fence([TOOL_RESULT_TAG, name && `name=${name}`, id && `id=${id}`].filter(Boolean).join(" "), content);

/** Placeholder arguments for the example call, from the tool's required parameters. */
function exampleArgs(tool: ToolDefinition): Record<string, unknown> {
  const schema = (tool.function.parameters ?? {}) as {
    properties?: Record<string, { type?: string | string[]; enum?: unknown[] }>;
    required?: string[];
  };
  const args: Record<string, unknown> = {};
  for (const key of schema.required ?? []) {
    const prop = schema.properties?.[key] ?? {};
    const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
    args[key] = prop.enum?.[0] ?? (type === "number" || type === "integer" ? 1 : type === "boolean" ? true : type === "array" ? [] : type === "object" ? {} : "...");
  }
  return args;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

/** Normalize OpenAI's tool_choice field. */
export function parseToolChoice(value: unknown): ToolChoice {
  if (value === "none" || value === "required") return value;
  if (value && typeof value === "object") {
    const name = (value as { function?: { name?: unknown } }).function?.name;
    if (typeof name === "string") return { name };
  }
  return "auto";
}

/** The <tools> section: calling convention plus the tool list. */
export function toolsSection(tools: ToolDefinition[]): string {
  const example = tools[0];
  const exampleCall = example
    ? fence(TOOL_CALL_TAG, JSON.stringify({ name: example.function.name, arguments: exampleArgs(example) }))
    : "";
  return `<tools>
You can use the tools listed below. They run in the user's environment and their results are sent back to you in the next message.

To call a tool, write a fenced code block with the language tag \`${TOOL_CALL_TAG}\` containing a single JSON object with "name" and "arguments", for example:

${exampleCall}

Rules:
- One tool call per block. To call several tools at once, write several blocks.
- The JSON must be valid: double quotes only, and newlines inside strings written as \\n.
- After your tool call blocks, stop. Never write tool results yourself; they arrive in the next message as \`${TOOL_RESULT_TAG}\` blocks.
- Only call tools listed here. If you don't need a tool, answer normally.

Available tools:

${renderTools(tools)}
</tools>`;
}

/** The closing reminder, placed last so the format is fresh in the model's mind. */
export function toolReminder(choice: ToolChoice): string {
  if (choice === "required") {
    return `You must call at least one tool now: reply with one or more \`${TOOL_CALL_TAG}\` blocks.`;
  }
  if (typeof choice === "object") {
    return `You must call the tool "${choice.name}" now: reply with a \`${TOOL_CALL_TAG}\` block for it.`;
  }
  return `If a tool is needed, reply with \`${TOOL_CALL_TAG}\` blocks as described in <tools> and then stop; otherwise reply normally.`;
}
