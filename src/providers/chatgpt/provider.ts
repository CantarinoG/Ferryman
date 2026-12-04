import type { BrowserManager } from "../../browser/manager.js";
import { contextLengthExceeded } from "../errors.js";
import { WebChatProvider, type WebChatOptions, type WebChatSite } from "../web-chat.js";
import { ChatGPTStreamParser } from "./stream-parser.js";

/**
 * chatgpt.com (logged out) has a ~24k-token context window: ~100k characters
 * of prose but only ~80k of dense code/JSON. A bare HTTP 400 for a prompt
 * longer than this is treated as "too long".
 */
const LONG_PROMPT = 70_000;

export const CHATGPT_SITE: WebChatSite = {
  id: "chatgpt",
  name: "chatgpt.com",
  url: "https://chatgpt.com/",
  models: [{ id: "chatgpt", ownedBy: "chatgpt.com" }],
  // The streaming reply request (logged-out web app). Not /conversation/prepare etc.
  streamUrl: /\/conversation(\/updates)?(\?|$)/,
  selectors: {
    composer: "textarea[name=prompt]",
    send: "[data-testid=send-button], button[aria-label='Send message']",
  },
  createParser: () => new ChatGPTStreamParser(),
  rejected: (status, prompt) =>
    // Very long prompts are refused outright with a bare 400.
    (status === 400 || status === 413) && prompt.length > LONG_PROMPT
      ? contextLengthExceeded(`the prompt (${prompt.length} characters) is too long for chatgpt.com.`)
      : null,
};

/** chatgpt.com, logged out. */
export class ChatGPTProvider extends WebChatProvider {
  constructor(browser: BrowserManager, options: WebChatOptions = {}) {
    super(browser, CHATGPT_SITE, options);
  }
}
