import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { profileDir, type BrowserManager, type Session } from "../browser/manager.js";
import { tapResponseStreams, type TapEvent } from "../browser/stream-tap.js";
import { toPrompt } from "../prompt/transcript.js";
import { emulateToolCalls } from "../tools/emulate.js";
import { classifyToollessReply, retryFailedReplies, retryNudge } from "../tools/guard.js";
import { TOOL_CALL_TAG } from "../tools/protocol.js";
import { debug } from "../util/debug.js";
import { EventQueue, TimeoutError } from "../util/event-queue.js";
import { contextLengthExceeded } from "./errors.js";
import type { ModelInfo, Provider, ProviderEvent, ProviderRequest } from "./types.js";

/** Parser error code meaning "the site rejected the prompt for being too long". */
export const INPUT_TOO_LARGE = "input_too_large";

export type ParseResult =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "done" }
  | { type: "error"; message: string; code?: string };

/** Turns the lines of a site's reply stream into text, completion or errors. */
export interface StreamParser {
  readonly done: boolean;
  /** Feed one line of the response body. */
  push(line: string): ParseResult[];
  /** The stream closed; flush whatever is left. */
  end(): ParseResult[];
}

/** Everything that differs between chat sites. */
export interface WebChatSite {
  /** Provider id, also used in logs. */
  id: string;
  /** Human-readable site name for error messages, e.g. "chatgpt.com". */
  name: string;
  url: string;
  models: ModelInfo[];
  /** The page's fetch() request that streams the reply. */
  streamUrl: RegExp;
  selectors: { composer: string; send: string };
  createParser(): StreamParser;
  /** Use the saved login profile `profiles/<id>` instead of a fresh, logged-out session. */
  profile?: boolean;
  /** Runs once the message box is visible, before typing: e.g. pick a model or mode. */
  prepare?(page: Page, request: { reasoningEffort?: string | undefined }): Promise<void>;
  /**
   * Prompts longer than `maxTyped` characters are uploaded as a .txt file
   * (via `attach`) with `instruction` typed in the box instead.
   */
  upload?: {
    maxTyped: number;
    attach(page: Page, file: string): Promise<void>;
    instruction: string;
  };
  /** Per-site timeout overrides. */
  timeouts?: Partial<WebChatTimeouts>;
  /**
   * A bare HTTP error status when the reply stream opens. Returns the error
   * to throw, e.g. "too long" for very long prompts; null for a generic error.
   */
  rejected?(status: number, prompt: string): Error | null;
}

export interface WebChatTimeouts {
  /** Page load until the message box is usable. */
  ready: number;
  /** Clicking send until the reply stream starts. */
  start: number;
  /** Re-click send after this long without a reply if the message is still unsent. */
  resend: number;
  /** Max silence between stream lines once started. */
  idle: number;
}

const DEFAULT_TIMEOUTS: WebChatTimeouts = { ready: 60_000, start: 30_000, resend: 5_000, idle: 120_000 };

/** Attempts per request when the model refuses to use its tools. */
const MAX_ATTEMPTS = 3;

export interface WebChatOptions {
  timeouts?: Partial<WebChatTimeouts>;
  /** Override the site's URL (tests point this at a local fake). */
  url?: string;
}

/**
 * Talks to a chat site through the browser: each request opens a fresh
 * session, types the flattened prompt, and streams the reply by tapping the
 * page's own response stream. Requests run one at a time.
 */
export class WebChatProvider implements Provider {
  readonly id: string;
  #lock: Promise<void> = Promise.resolve();
  readonly #timeouts: WebChatTimeouts;
  readonly #url: string;

  constructor(
    private readonly browser: BrowserManager,
    private readonly site: WebChatSite,
    options: WebChatOptions = {},
  ) {
    this.id = site.id;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...site.timeouts, ...options.timeouts };
    this.#url = options.url ?? site.url;
  }

  models(): ModelInfo[] {
    return this.site.models;
  }

  async *chat(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const release = await this.#acquire();
    try {
      // Once the client has left, emit nothing more: stop right away so the
      // site is free for the next request.
      for await (const event of this.#chat(request)) {
        if (request.signal.aborted) return;
        yield event;
      }
    } finally {
      release();
    }
  }

  async *#chat({ messages, tools = [], toolChoice = "auto", reasoningEffort, signal }: ProviderRequest): AsyncIterable<ProviderEvent> {
    if (signal.aborted) return;
    // Chat sites have no tool calling of their own: describe the tools in
    // the prompt and turn the tool_call blocks the model writes back into
    // real calls.
    const activeTools = toolChoice === "none" ? [] : tools;
    const prompt = toPrompt(messages, { tools: activeTools, toolChoice });
    if (activeTools.length === 0) {
      yield* this.#run(prompt, reasoningEffort, signal);
      return;
    }
    // The model sometimes refuses to use its tools, pretends it already
    // did, or announces the next step ("I'll read X.") without calling the
    // tool. Such replies are retried with a note explaining what was wrong.
    const newTurn = messages.at(-1)?.role === "user";
    yield* retryFailedReplies(
      (previous) => {
        const retryPrompt = previous ? `${prompt}\n\n${retryNudge(previous.reason, previous.text, TOOL_CALL_TAG)}` : prompt;
        return emulateToolCalls(this.#run(retryPrompt, reasoningEffort, signal), activeTools);
      },
      {
        maxAttempts: MAX_ATTEMPTS,
        check: (text) => classifyToollessReply(text, newTurn),
        onRetry: (reason, text, next) =>
          console.error(`${this.id}: tool-less reply (${reason}), retrying ${next}/${MAX_ATTEMPTS}: ${JSON.stringify(text.slice(0, 120))}`),
      },
    );
  }

  /** Serializes requests: a simple FIFO mutex. */
  async #acquire(): Promise<() => void> {
    let release!: () => void;
    const previous = this.#lock;
    this.#lock = new Promise<void>((resolve) => (release = resolve));
    await previous;
    return release;
  }

  async *#run(prompt: string, reasoningEffort: string | undefined, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    const { name, selectors } = this.site;
    const tooLong = () => contextLengthExceeded(`the prompt (${prompt.length} characters) is too long for ${name}.`);
    let session: Session | undefined;
    let uploadDir: string | undefined;
    let stopWatching = () => {};
    const closeSession = () => session?.close();
    // A cancelled request must stop now: close its page (instead of keeping
    // it for reuse) so whatever it's waiting on fails at once.
    const discardSession = async () => {
      log("cancelled: closing its page");
      await session?.close({ discard: true });
      log("cancelled: page closed");
    };
    signal.addEventListener("abort", discardSession, { once: true });
    const log = (message: string) => debug(this.id, message);
    log(`request: ${prompt.length} chars, effort ${reasoningEffort ?? "default"}`);
    try {
      session = await this.browser.newSession(this.site.profile ? { profile: profileDir(this.id) } : {});
      const { page } = session;
      const events = new EventQueue<TapEvent>();
      await tapResponseStreams(page, this.site.streamUrl, (e) => events.push(e));
      // If the window is closed or the browser dies, stop waiting at once.
      const onClose = () => events.push({ kind: "error", message: "the browser window was closed" });
      page.once("close", onClose);
      stopWatching = () => page.off("close", onClose);

      log("browser page ready, loading site");
      await page.goto(this.#url, { waitUntil: "domcontentloaded", timeout: this.#timeouts.ready });
      log("site loaded, waiting for message box");
      const composer = page.locator(selectors.composer);
      try {
        await composer.waitFor({ state: "visible", timeout: this.#timeouts.ready });
      } catch {
        throw new Error(`${name} didn't show its message box (page title: "${await page.title().catch(() => "?")}"). It may be blocking the browser or have changed its layout.`);
      }
      log("message box visible");
      await this.site.prepare?.(page, { reasoningEffort });
      log("prepared");
      const upload = this.site.upload;
      if (upload && prompt.length > upload.maxTyped) {
        // Too long for the message box: send it as a file.
        uploadDir = await mkdtemp(join(tmpdir(), "ferryman-"));
        const file = join(uploadDir, "conversation.txt");
        await writeFile(file, prompt);
        await upload.attach(page, file);
        log("file attached");
        await composer.fill(upload.instruction);
      } else {
        await composer.fill(prompt);
      }
      log("text filled, sending");
      const send = page.locator(selectors.send).first();
      await send.click({ timeout: this.#timeouts.start });
      log("send clicked");

      // Wait for the reply stream to open. A click that lands before the page
      // has finished wiring up its handlers does nothing, so if nothing starts
      // and our message is still in the box, click again. (A successful send
      // clears the box, so this can't send the message twice.)
      const startBy = Date.now() + this.#timeouts.start;
      for (;;) {
        const remaining = startBy - Date.now();
        let event: TapEvent;
        try {
          event = await events.take(Math.min(this.#timeouts.resend, Math.max(remaining, 1)), signal, `${name} to start replying`);
        } catch (err) {
          if (!(err instanceof TimeoutError) || Date.now() >= startBy) throw err;
          const unsent = (await composer.inputValue().catch(() => "")).length > 0;
          if (unsent && (await send.isEnabled().catch(() => false))) await send.click({ timeout: 5_000 }).catch(() => {});
          continue;
        }
        if (event.kind === "open") {
          if (event.status >= 400) {
            throw this.site.rejected?.(event.status, prompt) ?? new Error(`${name} rejected the message (HTTP ${event.status}).`);
          }
          break;
        }
        if (event.kind === "error") throw new Error(`Couldn't read ${name}'s reply: ${event.message}`);
      }

      log("reply started");
      const parser = this.site.createParser();
      while (!parser.done) {
        const event = await events.take(this.#timeouts.idle, signal, `more of ${name}'s reply`);
        if (event.kind === "error") throw new Error(`Couldn't read ${name}'s reply: ${event.message}`);
        const results = event.kind === "line" ? parser.push(event.line) : event.kind === "close" ? parser.end() : [];
        for (const result of results) {
          if (result.type === "text" || result.type === "reasoning") yield { type: result.type, text: result.text };
          else if (result.type === "error") throw result.code === INPUT_TOO_LARGE ? tooLong() : new Error(result.message);
          else {
            log("reply finished");
            yield { type: "finish", reason: "stop" };
          }
        }
      }
    } catch (err) {
      if (signal.aborted) {
        log(`stopped after cancel (${(err as Error).message.split("\n")[0]})`);
        return;
      }
      log(`failed: ${(err as Error).message.split("\n")[0]}`);
      throw err;
    } finally {
      stopWatching();
      signal.removeEventListener("abort", discardSession);
      await closeSession();
      if (uploadDir) await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
