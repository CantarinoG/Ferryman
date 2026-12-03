import type { BrowserManager, Session } from "../../browser/manager.js";
import { tapResponseStreams, type TapEvent } from "../../browser/stream-tap.js";
import { toPrompt } from "../../prompt/transcript.js";
import { emulateToolCalls } from "../../tools/emulate.js";
import { classifyToollessReply, retryFailedReplies, retryNudge } from "../../tools/guard.js";
import { TOOL_CALL_TAG } from "../../tools/protocol.js";
import { EventQueue } from "../../util/event-queue.js";
import { contextLengthExceeded } from "../errors.js";
import type { ModelInfo, Provider, ProviderEvent, ProviderRequest } from "../types.js";
import { ChatGPTStreamParser, INPUT_TOO_LARGE } from "./stream-parser.js";

const URL = "https://chatgpt.com/";
/** The streaming reply request (logged-out web app). Not /conversation/prepare etc. */
const STREAM_URL = /\/conversation(\/updates)?(\?|$)/;
/** Attempts per request when the model refuses to use its tools. */
const MAX_ATTEMPTS = 3;
/** chatgpt.com (logged out) accepts prompts up to roughly 100k characters. */
const LONG_PROMPT = 100_000;
const SELECTORS = {
  composer: "textarea[name=prompt]",
  send: "[data-testid=send-button], button[aria-label='Send message']",
};

export interface ChatGPTTimeouts {
  /** Page load until the message box is usable. */
  ready: number;
  /** Clicking send until the reply stream starts. */
  start: number;
  /** Max silence between stream lines once started. */
  idle: number;
}

const DEFAULT_TIMEOUTS: ChatGPTTimeouts = { ready: 60_000, start: 30_000, idle: 120_000 };

/**
 * Talks to chatgpt.com (logged out) through the browser: each request opens a
 * fresh session, types the flattened prompt, and streams the reply by tapping
 * the page's own response stream. Requests run one at a time.
 */
export class ChatGPTProvider implements Provider {
  readonly id = "chatgpt";
  #lock: Promise<void> = Promise.resolve();
  readonly #timeouts: ChatGPTTimeouts;

  constructor(
    private readonly browser: BrowserManager,
    timeouts: Partial<ChatGPTTimeouts> = {},
  ) {
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  }

  models(): ModelInfo[] {
    return [{ id: "chatgpt", ownedBy: "chatgpt.com" }];
  }

  async *chat({ messages, tools = [], toolChoice = "auto", signal }: ProviderRequest): AsyncIterable<ProviderEvent> {
    const release = await this.#acquire();
    try {
      if (signal.aborted) return;
      // chatgpt.com has no tool calling of its own: describe the tools in the
      // prompt and turn the tool_call blocks it writes back into real calls.
      const activeTools = toolChoice === "none" ? [] : tools;
      const prompt = toPrompt(messages, { tools: activeTools, toolChoice });
      if (activeTools.length === 0) {
        yield* this.#run(prompt, signal);
        return;
      }
      // The model sometimes refuses to use its tools, pretends it already
      // did, or announces the next step ("I'll read X.") without calling the
      // tool. Such replies are retried with a note explaining what was wrong.
      const newTurn = messages.at(-1)?.role === "user";
      yield* retryFailedReplies(
        (previous) => {
          const retryPrompt = previous ? `${prompt}\n\n${retryNudge(previous.reason, previous.text, TOOL_CALL_TAG)}` : prompt;
          return emulateToolCalls(this.#run(retryPrompt, signal), activeTools);
        },
        {
          maxAttempts: MAX_ATTEMPTS,
          check: (text) => classifyToollessReply(text, newTurn),
          onRetry: (reason, text, next) =>
            console.error(`chatgpt: tool-less reply (${reason}), retrying ${next}/${MAX_ATTEMPTS}: ${JSON.stringify(text.slice(0, 120))}`),
        },
      );
    } finally {
      release();
    }
  }

  /** Serializes requests: a simple FIFO mutex. */
  async #acquire(): Promise<() => void> {
    let release!: () => void;
    const previous = this.#lock;
    this.#lock = new Promise<void>((resolve) => (release = resolve));
    await previous;
    return release;
  }

  async *#run(prompt: string, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    let session: Session | undefined;
    const closeSession = () => session?.close();
    signal.addEventListener("abort", closeSession, { once: true });
    try {
      session = await this.browser.newSession();
      const { page } = session;
      const events = new EventQueue<TapEvent>();
      await tapResponseStreams(page, STREAM_URL, (e) => events.push(e));

      await page.goto(URL, { waitUntil: "domcontentloaded", timeout: this.#timeouts.ready });
      const composer = page.locator(SELECTORS.composer);
      try {
        await composer.waitFor({ state: "visible", timeout: this.#timeouts.ready });
      } catch {
        throw new Error(`chatgpt.com didn't show its message box (page title: "${await page.title().catch(() => "?")}"). It may be blocking the browser or have changed its layout.`);
      }
      await composer.fill(prompt);
      await page.locator(SELECTORS.send).first().click({ timeout: this.#timeouts.start });

      // Wait for the reply stream to open.
      for (;;) {
        const event = await events.take(this.#timeouts.start, signal, "chatgpt.com to start replying");
        if (event.kind === "open") {
          if (event.status >= 400) {
            // Very long prompts are refused outright with a bare 400.
            if ((event.status === 400 || event.status === 413) && prompt.length > LONG_PROMPT) {
              throw contextLengthExceeded(`the prompt (${prompt.length} characters) is too long for chatgpt.com.`);
            }
            throw new Error(`chatgpt.com rejected the message (HTTP ${event.status}).`);
          }
          break;
        }
        if (event.kind === "error") throw new Error(`Couldn't read chatgpt.com's reply: ${event.message}`);
      }

      const parser = new ChatGPTStreamParser();
      while (!parser.done) {
        const event = await events.take(this.#timeouts.idle, signal, "more of chatgpt.com's reply");
        const results =
          event.kind === "line" ? parser.push(event.line)
          : event.kind === "close" ? parser.end()
          : event.kind === "error" ? (() => { throw new Error(`Couldn't read chatgpt.com's reply: ${event.message}`); })()
          : [];
        for (const result of results) {
          if (result.type === "text") yield { type: "text", text: result.text };
          else if (result.type === "error") {
            if (result.code === INPUT_TOO_LARGE) throw contextLengthExceeded(`the prompt (${prompt.length} characters) is too long for chatgpt.com.`);
            throw new Error(result.message);
          }
          else yield { type: "finish", reason: "stop" };
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      throw err;
    } finally {
      signal.removeEventListener("abort", closeSession);
      await closeSession();
    }
  }
}
