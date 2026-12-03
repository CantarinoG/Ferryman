/**
 * Parses the NDJSON stream chatgpt.com's web app receives while a reply is
 * generated (`application/vnd.openai.conversation-source+ndjson`).
 *
 * Relevant lines look like:
 *   {"type":"content","messageId":"…","revision":2,"mode":"append","markdown":"",
 *    "dil":{"fallbackMarkdown":"<full markdown so far>"},"status":"streaming"}
 *   {"type":"content",…,"status":"complete"}
 *   {"type":"control","detail":{"kind":"terminal-received","terminalKind":"complete"}}
 *   {"type":"end"}
 *
 * Failures arrive as HTTP 200 streams with no content and a control line,
 * in (at least) two shapes:
 *   {"kind":"terminal-received","terminalKind":"failed","upstreamErrorCode":"input_too_large"}
 *   {"kind":"failed","upstreamHttpStatus":413,"upstreamErrorCode":"message_length_exceeds_limit"}
 *
 * Each content line carries a *snapshot* of the whole reply rather than a
 * delta, and early snapshots can differ from later ones (e.g. "\- item" before
 * becoming "- item."). So text is only emitted once it is stable: the part
 * shared by two consecutive snapshots. Whatever remains is flushed when the
 * reply completes.
 */

import { unescapeMarkdown } from "./unescape.js";

export type ParseResult =
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error"; message: string; code?: string };

/** Normalized code for "chatgpt.com rejected the prompt for being too long". */
export const INPUT_TOO_LARGE = "input_too_large";
const TOO_LARGE_CODES = new Set([INPUT_TOO_LARGE, "message_length_exceeds_limit"]);

interface ContentLine {
  type: "content";
  messageId?: string;
  mode?: string;
  markdown?: unknown;
  status?: string;
  dil?: { fallbackMarkdown?: unknown };
}

const commonPrefixLength = (a: string, b: string) => {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
};

export class ChatGPTStreamParser {
  #messageId: string | null = null;
  /** Reply text exactly as chatgpt.com sent it. */
  #raw = "";
  /** #raw with needless Markdown escapes removed; what clients get. */
  #snapshot = "";
  #emitted = "";
  #done = false;

  /** Full reply text so far (including the not-yet-stable tail). */
  get text(): string {
    return this.#snapshot;
  }

  get done(): boolean {
    return this.#done;
  }

  /** Feed one NDJSON line; returns the events it produced. */
  push(line: string): ParseResult[] {
    if (this.#done) return [];
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      return [];
    }
    if (typeof data !== "object" || data === null) return [];
    const msg = data as { type?: unknown; error?: unknown };

    if (msg.type === "content") return this.#content(data as ContentLine);
    if (msg.type === "control") return this.#control((data as { detail?: Record<string, unknown> }).detail ?? {});
    if (msg.type === "end") return this.#finish();
    if (msg.type === "error" || msg.error) {
      this.#done = true;
      const detail = typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error ?? data);
      return [{ type: "error", message: `ChatGPT returned an error: ${detail}` }];
    }
    return [];
  }

  /** Call when the stream closes; flushes any remaining text. */
  end(): ParseResult[] {
    return this.#finish();
  }

  #control(detail: Record<string, unknown>): ParseResult[] {
    const failed = detail.kind === "failed" || (detail.kind === "terminal-received" && detail.terminalKind === "failed");
    if (!failed) return [];
    this.#done = true;
    const code = typeof detail.upstreamErrorCode === "string" ? detail.upstreamErrorCode : undefined;
    const status = detail.upstreamHttpStatus ?? detail.failureStatus;
    if ((code && TOO_LARGE_CODES.has(code)) || status === 413) {
      return [{ type: "error", code: INPUT_TOO_LARGE, message: `The prompt is too long for chatgpt.com (${code ?? "HTTP 413"}).` }];
    }
    const reason = [detail.terminalKind ?? detail.kind, code, detail.failureReason].filter((x) => typeof x === "string").join(", ");
    return [{ type: "error", ...(code ? { code } : {}), message: `chatgpt.com failed to reply (${reason || "unknown reason"}).` }];
  }

  #content(line: ContentLine): ParseResult[] {
    // Only follow the first assistant message of the stream.
    if (line.messageId) {
      if (this.#messageId === null) this.#messageId = line.messageId;
      else if (line.messageId !== this.#messageId) return [];
    }

    const fallback = line.dil?.fallbackMarkdown;
    const markdown = typeof line.markdown === "string" ? line.markdown : "";
    if (typeof fallback === "string") this.#raw = fallback;
    else if (markdown) this.#raw = line.mode === "append" ? this.#raw + markdown : markdown;
    const next = unescapeMarkdown(this.#raw);

    const results: ParseResult[] = [];
    if (next !== this.#snapshot) {
      // Stable = shared with the previous snapshot; never commit trailing whitespace.
      const stable = Math.min(commonPrefixLength(this.#snapshot, next), next.trimEnd().length);
      results.push(...this.#emitUpTo(next, stable));
      this.#snapshot = next;
    }
    if (line.status === "complete") results.push(...this.#finish());
    return results;
  }

  #emitUpTo(source: string, length: number): ParseResult[] {
    if (length <= this.#emitted.length) return [];
    const candidate = source.slice(0, length);
    if (!candidate.startsWith(this.#emitted)) return []; // diverged; wait for the final text
    const text = candidate.slice(this.#emitted.length);
    this.#emitted = candidate;
    return [{ type: "text", text }];
  }

  #finish(): ParseResult[] {
    if (this.#done) return [];
    this.#done = true;
    const final = this.#snapshot.trimEnd();
    if (!final) return [{ type: "error", code: "empty_reply", message: "chatgpt.com returned an empty reply." }];
    const results = this.#emitUpTo(final, final.length);
    results.push({ type: "done" });
    return results;
  }
}
