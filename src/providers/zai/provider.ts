import type { BrowserManager } from "../../browser/manager.js";
import { WebChatProvider, type WebChatOptions, type WebChatSite } from "../web-chat.js";
import { ZaiStreamParser } from "./stream-parser.js";

export const ZAI_SITE: WebChatSite = {
  id: "zai",
  name: "chat.z.ai",
  url: "https://chat.z.ai/",
  // Guests get GLM-5.3-Flash (internally "x-preview-l").
  models: [{ id: "zai", ownedBy: "chat.z.ai" }],
  streamUrl: /\/api\/v2\/chat\/completions(\?|$)/,
  selectors: {
    composer: "textarea#chat-input",
    send: "#send-message-button",
  },
  createParser: () => new ZaiStreamParser(),
};

/** chat.z.ai (GLM), logged out as a guest. */
export class ZaiProvider extends WebChatProvider {
  constructor(browser: BrowserManager, options: WebChatOptions = {}) {
    super(browser, ZAI_SITE, options);
  }
}
