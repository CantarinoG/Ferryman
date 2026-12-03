import type { ToolDefinition } from "../openai/types.js";

type Schema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  additionalProperties?: boolean | Schema;
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** TypeScript-like type for a JSON Schema, e.g. `"a" | "b"`, `string[]`, `{ x: number }`. */
export function schemaType(schema: Schema | undefined, depth = 0): string {
  if (!schema || typeof schema !== "object") return "any";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  const union = schema.anyOf ?? schema.oneOf;
  if (union) return [...new Set(union.map((s) => schemaType(s, depth)))].join(" | ");
  if (schema.allOf) return schema.allOf.map((s) => schemaType(s, depth)).join(" & ");

  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length > 1) return types.map((t) => schemaType({ ...schema, type: t }, depth)).join(" | ");
  switch (types[0]) {
    case "string":
      return "string";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const inner = schemaType(schema.items, depth);
      return /[|&]/.test(inner) ? `(${inner})[]` : `${inner}[]`;
    }
    case "object":
    case undefined:
      if (!schema.properties) return types[0] === "object" ? "object" : "any";
      if (depth >= 2) return "object";
      return `{ ${Object.entries(schema.properties)
        .map(([key, value]) => `${key}${schema.required?.includes(key) ? "" : "?"}: ${schemaType(value, depth + 1)}`)
        .join(", ")} }`;
    default:
      return "any";
  }
}

/** Notes worth telling the model that the type alone doesn't capture. */
function constraints(schema: Schema): string[] {
  const notes: string[] = [];
  const range = (lo?: number, loEx?: number, hi?: number, hiEx?: number) => {
    if (lo !== undefined) notes.push(`>= ${lo}`);
    if (loEx !== undefined) notes.push(`> ${loEx}`);
    if (hi !== undefined) notes.push(`<= ${hi}`);
    if (hiEx !== undefined) notes.push(`< ${hiEx}`);
  };
  range(schema.minimum, schema.exclusiveMinimum, schema.maximum, schema.exclusiveMaximum);
  if (schema.minLength !== undefined) notes.push(`min length ${schema.minLength}`);
  if (schema.maxLength !== undefined) notes.push(`max length ${schema.maxLength}`);
  if (schema.minItems !== undefined) notes.push(`min ${schema.minItems} items`);
  if (schema.maxItems !== undefined) notes.push(`max ${schema.maxItems} items`);
  if (schema.pattern !== undefined) notes.push(`pattern ${schema.pattern}`);
  if (schema.default !== undefined) notes.push(`default ${JSON.stringify(schema.default)}`);
  return notes;
}

/** One tool as a short, model-friendly block. */
export function renderTool(tool: ToolDefinition): string {
  const { name, description, parameters } = tool.function;
  const schema = (parameters ?? {}) as Schema;
  const lines = [`### ${name}`];
  if (description?.trim()) lines.push(description.trim());

  const props = Object.entries(schema.properties ?? {});
  if (props.length === 0) {
    lines.push("Arguments: none");
  } else {
    lines.push("Arguments:");
    for (const [key, prop] of props) {
      const optional = schema.required?.includes(key) ? "" : "?";
      const extra = [...constraints(prop)];
      const desc = prop.description ? ` — ${oneLine(prop.description)}` : "";
      lines.push(`- ${key}${optional}: ${schemaType(prop, 1)}${extra.length ? ` (${extra.join(", ")})` : ""}${desc}`);
    }
  }
  return lines.join("\n");
}

export function renderTools(tools: ToolDefinition[]): string {
  return tools.map(renderTool).join("\n\n");
}
