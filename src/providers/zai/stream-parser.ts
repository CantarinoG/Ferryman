/**
 * Parses the Server-Sent Events stream chat.z.ai's web app receives while a
 * reply is generated (POST /api/v2/chat/completions, text/event-stream).
 *
 * Lines look like:
 *   data: {"type":"chat:completion","data":{"delta_content":"…","phase":"thinking"}}
 *   data: {"type":"chat:completion","data":{"delta_content":"…","phase":"answer"}}
 *   data: {"type":"chat:completion","data":{"phase":"other","usage":{…}}}
 *   data: {"type":"chat:completion","data":{"phase":"done","done":true}}
 *
 * Unlike chatgpt.com, each event carries a delta of plain Markdown, so answer
 * text is passed straight through. Thinking is skipped for now.
 */

import { INPUT_TOO_LARGE, type ParseResult, type StreamParser } from "../web-chat.js";

const TOO_LARGE = /too long|too large|exceed|context length|maximum context|max(?:imum)? length/i;

interface CompletionData {
  phase?: unknown;
  delta_content?: unknown;
  done?: unknown;
  error?: unknown;
}

const errorText = (error: unknown): string => {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const e = error as { detail?: unknown; message?: unknown; msg?: unknown };
    for (const value of [e.detail, e.message, e.msg]) if (typeof value === "string" && value) return value;
  }
  return JSON.stringify(error);
};

export class ZaiStreamParser implements StreamParser {
  #text = "";
  #done = false;

  get done(): boolean {
    return this.#done;
  }

  push(line: string): ParseResult[] {
    if (this.#done || !line.startsWith("data:")) return [];
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") return this.#finish();
    let message: { type?: unknown; data?: CompletionData; error?: unknown };
    try {
      message = JSON.parse(payload);
    } catch {
      return [];
    }
    if (typeof message !== "object" || message === null) return [];
    const data: CompletionData = typeof message.data === "object" && message.data !== null ? message.data : {};

    const error = message.error ?? data.error;
    if (error) {
      this.#done = true;
      const detail = errorText(error);
      return [{ type: "error", message: `chat.z.ai returned an error: ${detail}`, ...(TOO_LARGE.test(detail) ? { code: INPUT_TOO_LARGE } : {}) }];
    }
    if (data.phase === "answer" && typeof data.delta_content === "string" && data.delta_content) {
      this.#text += data.delta_content;
      return [{ type: "text", text: data.delta_content }];
    }
    if (data.done === true || data.phase === "done") return this.#finish();
    return [];
  }

  end(): ParseResult[] {
    return this.#finish();
  }

  #finish(): ParseResult[] {
    if (this.#done) return [];
    this.#done = true;
    if (!this.#text.trim()) return [{ type: "error", code: "empty_reply", message: "chat.z.ai returned an empty reply." }];
    return [{ type: "done" }];
  }
}
