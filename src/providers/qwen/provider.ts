import type { Page } from "playwright-core";
import type { BrowserManager } from "../../browser/manager.js";
import { debug } from "../../util/debug.js";
import { WebChatProvider, type WebChatOptions, type WebChatSite } from "../web-chat.js";
import { QwenStreamParser } from "./stream-parser.js";

/** The model picked in chat.qwen.ai's menu before each request. */
export const QWEN_MODEL = "Qwen4-Max";

export type QwenMode = "Fast" | "Auto" | "Thinking";

/**
 * chat.qwen.ai's mode for a requested reasoning effort (OpenCode's effort
 * variants): low → Fast, medium → Auto, high → Thinking. Thinking by default.
 */
export function qwenMode(effort: string | undefined): QwenMode {
  if (effort === "minimal" || effort === "low") return "Fast";
  if (effort === "medium") return "Auto";
  return "Thinking";
}

/** The message box refuses more than 131,072 characters; longer prompts go as a file. */
const MAX_TYPED = 120_000;

const NOT_LOGGED_IN =
  "chat.qwen.ai isn't logged in. Run `npm start -- login qwen`, sign in in the window that opens, close it, then restart Ferryman.";

/** Opens a dropdown via `trigger` and picks `option`, unless it's already selected. */
async function choose(page: Page, what: string, trigger: ReturnType<Page["locator"]>, option: string): Promise<void> {
  const current = (await trigger.innerText({ timeout: 10_000 }).catch(() => "")).trim();
  debug("qwen", `${what} is "${current.split("\n")[0]}", want "${option}"`);
  if (current.split("\n")[0] === option) return;
  await trigger.click({ timeout: 10_000 });
  try {
    await page.getByText(option, { exact: true }).last().click({ timeout: 10_000 });
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`chat.qwen.ai doesn't offer the ${what} "${option}" (currently "${current}"). It may need a different account, or the page changed.`);
  }
  debug("qwen", `${what} picked`);
}

async function prepare(page: Page, { reasoningEffort }: { reasoningEffort?: string | undefined }): Promise<void> {
  if (await page.getByRole("button", { name: /^log in$/i }).first().isVisible().catch(() => false)) {
    throw new Error(NOT_LOGGED_IN);
  }
  // The page keeps loading after the message box shows, and once it's done it
  // resets the model to the default; let it settle before picking anything.
  await page.waitForTimeout(5_000);
  debug("qwen", "settled");
  // Picking a mode switches the model back to the site's default, so pick the
  // mode first and the model second, then check that both stuck.
  const mode = qwenMode(reasoningEffort);
  const modeTrigger = page.getByText(/^(Auto|Thinking|Fast)$/).last();
  const modelTrigger = page.locator(".wms-trigger").first();
  await choose(page, "mode", modeTrigger, mode);
  await choose(page, "model", modelTrigger, QWEN_MODEL);
  const picked = async (trigger: ReturnType<Page["locator"]>) => (await trigger.innerText({ timeout: 10_000 }).catch(() => "")).trim().split("\n")[0];
  const [model, got] = [await picked(modelTrigger), await picked(modeTrigger)];
  if (model !== QWEN_MODEL || got !== mode) {
    throw new Error(`chat.qwen.ai didn't keep the chosen model and mode (wanted ${QWEN_MODEL} ${mode}, got ${model} ${got}). The page may have changed.`);
  }
}

/**
 * Attaches a file like a person would: "+" → "Upload attachment" → file dialog.
 * The menu animates open, and a click during the animation can miss, so wait
 * for the item and retry a few times. The first click in a fresh page usually
 * opens no dialog at all (the upload code loads first, and by then the
 * browser no longer counts it as a click), so the first try gives up quickly.
 */
async function attach(page: Page, file: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      debug("qwen", `attach attempt ${attempt}: opening + menu`);
      // Firefox won't open a file dialog for a window in the background.
      await page.bringToFront().catch(() => {});
      await page.locator(".mode-select-open").first().click({ timeout: 10_000 });
      const item = page.getByText("Upload attachment", { exact: false }).first();
      await item.waitFor({ state: "visible", timeout: 10_000 });
      debug("qwen", "menu open, choosing file");
      await page.waitForTimeout(500);
      const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: attempt === 1 ? 3_000 : 10_000 }), item.click({ timeout: 10_000 })]);
      await chooser.setFiles(file);
      debug("qwen", "file chosen, waiting for it to appear");
      break;
    } catch (err) {
      debug("qwen", `attach attempt ${attempt} failed: ${(err as Error).message.split("\n")[0]}`);
      await page.keyboard.press("Escape").catch(() => {});
      if (attempt >= 4) throw new Error(`Couldn't attach the conversation file on chat.qwen.ai: ${(err as Error).message.split("\n")[0]}`);
      await page.waitForTimeout(1000);
    }
  }
  const name = file.split(/[\\/]/).pop()!;
  await page.getByText(name).first().waitFor({ timeout: 60_000 });
}

export const QWEN_SITE: WebChatSite = {
  id: "qwen",
  name: "chat.qwen.ai",
  url: "https://chat.qwen.ai/",
  models: [{ id: "qwen", ownedBy: "chat.qwen.ai" }],
  streamUrl: /\/api\/v2\/chat\/completions(\?|$)/,
  selectors: {
    composer: "textarea:visible",
    send: "button.send-button",
  },
  createParser: () => new QwenStreamParser(),
  profile: true,
  prepare,
  upload: {
    maxTyped: MAX_TYPED,
    attach,
    instruction:
      "The attached file conversation.txt holds our whole conversation so far, including your instructions and any tools. Read all of it, then reply to the last message as the assistant, following those instructions exactly.",
  },
  // Uploading and parsing a large file can take a while before the reply starts.
  timeouts: { start: 120_000 },
};

/** chat.qwen.ai, signed in with a saved profile; Qwen4-Max, mode chosen by reasoning effort. */
export class QwenProvider extends WebChatProvider {
  constructor(browser: BrowserManager, options: WebChatOptions = {}) {
    super(browser, QWEN_SITE, options);
  }
}
