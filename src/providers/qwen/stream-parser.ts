/**
 * Parses the Server-Sent Events stream chat.qwen.ai's web app receives while
 * a reply is generated (POST /api/v2/chat/completions, incremental output).
 *
 * Lines look like:
 *   data: {"response.created":{"chat_id":"…","response_id":"A","response_index":"0"}}
 *   data: {"choices":[{"delta":{"content":"","phase":"thinking_summary","extra":{…},"status":"typing"}}],"response_id":"A"}
 *   data: {"choices":[{"delta":{"content":"Hello","phase":"answer","status":"typing"}}],"response_id":"A"}
 *   data: {"choices":[{"delta":{"content":"","phase":"answer","status":"finished"}}],"response_id":"A"}
 *
 * A stream can carry two replies at once (two response.created events, the
 * second for an A/B comparison). The page shows response_index "0", so only
 * that reply is followed. Answer deltas are plain Markdown.
 *
 * Thinking arrives as phase "thinking_summary" events whose `extra` holds a
 * snapshot of the whole summary so far (step titles and thoughts), repeated
 * as it grows; it is rendered to Markdown and only the new part is sent on.
 */

import { INPUT_TOO_LARGE, type ParseResult, type StreamParser } from "../web-chat.js";

const TOO_LARGE = /too long|too large|exceed|context length|maximum context|max(?:imum)? length|token limit/i;

interface Delta {
  content?: unknown;
  phase?: unknown;
  status?: unknown;
  extra?: { summary_title?: { content?: unknown }; summary_thought?: { content?: unknown } };
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** Renders a thinking-summary snapshot: "**title**\n\nthought" per step. */
function renderThinking(extra: Delta["extra"]): string {
  const titles = strings(extra?.summary_title?.content);
  const thoughts = strings(extra?.summary_thought?.content);
  const steps: string[] = [];
  for (let i = 0; i < Math.max(titles.length, thoughts.length); i++) {
    const title = titles[i]?.trim();
    const thought = thoughts[i]?.trim();
    steps.push([title ? `**${title}**` : "", thought ?? ""].filter(Boolean).join("\n\n"));
  }
  return steps.filter(Boolean).join("\n\n");
}

interface Event {
  "response.created"?: { response_id?: unknown; response_index?: unknown };
  choices?: Array<{ delta?: Delta }>;
  response_id?: unknown;
  error?: unknown;
  success?: unknown;
  data?: unknown;
  code?: unknown;
  msg?: unknown;
  message?: unknown;
}

const errorText = (event: Event): string | null => {
  const candidates: unknown[] = [];
  if (event.error) candidates.push(event.error);
  if (event.success === false) candidates.push(event.data, event.msg, event.message, event.code);
  for (const c of candidates) {
    if (typeof c === "string" && c) return c;
    if (typeof c === "object" && c !== null) {
      const o = c as Record<string, unknown>;
      for (const key of ["details", "detail", "message", "msg", "code"]) {
        if (typeof o[key] === "string" && o[key]) return o[key] as string;
      }
      return JSON.stringify(c);
    }
  }
  return candidates.length > 0 ? JSON.stringify(event) : null;
};

export class QwenStreamParser implements StreamParser {
  /** The reply being followed: response_index "0", or the first one to answer. */
  #responseId: string | null = null;
  #text = "";
  /** Thinking already sent on. */
  #thinking = "";
  #done = false;

  get done(): boolean {
    return this.#done;
  }

  push(line: string): ParseResult[] {
    if (this.#done) return [];
    // Errors can also come back as a plain JSON body instead of an SSE stream.
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!payload.startsWith("{")) return payload === "[DONE]" ? this.#finish() : [];
    let event: Event;
    try {
      event = JSON.parse(payload);
    } catch {
      return [];
    }

    const error = errorText(event);
    if (error) {
      this.#done = true;
      return [{ type: "error", message: `chat.qwen.ai returned an error: ${error}`, ...(TOO_LARGE.test(error) ? { code: INPUT_TOO_LARGE } : {}) }];
    }

    const created = event["response.created"];
    if (created) {
      if (String(created.response_index) === "0" && typeof created.response_id === "string") this.#responseId = created.response_id;
      return [];
    }

    const delta = event.choices?.[0]?.delta;
    if (!delta || (delta.phase !== "answer" && delta.phase !== "thinking_summary")) return [];
    const id = typeof event.response_id === "string" ? event.response_id : null;
    if (id) {
      if (this.#responseId === null) this.#responseId = id;
      else if (id !== this.#responseId) return [];
    }

    if (delta.phase === "thinking_summary") {
      const thinking = renderThinking(delta.extra);
      // Snapshots only grow; send the new part (skip any that don't extend what was sent).
      if (thinking.length <= this.#thinking.length || !thinking.startsWith(this.#thinking)) return [];
      const added = thinking.slice(this.#thinking.length);
      this.#thinking = thinking;
      return [{ type: "reasoning", text: added }];
    }

    const results: ParseResult[] = [];
    if (typeof delta.content === "string" && delta.content) {
      this.#text += delta.content;
      results.push({ type: "text", text: delta.content });
    }
    if (delta.status === "finished") results.push(...this.#finish());
    return results;
  }

  end(): ParseResult[] {
    return this.#finish();
  }

  #finish(): ParseResult[] {
    if (this.#done) return [];
    this.#done = true;
    if (!this.#text.trim()) return [{ type: "error", code: "empty_reply", message: "chat.qwen.ai returned an empty reply." }];
    return [{ type: "done" }];
  }
}
