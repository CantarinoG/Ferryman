/**
 * Drives the real ChatGPT provider (real headless Camoufox, real stream tap)
 * against a local fake of chatgpt.com that speaks its NDJSON stream format.
 * Skipped when Camoufox isn't installed, unless FERRYMAN_REQUIRE_BROWSER=1.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { listInstalled } from "camoufox";
import { BrowserManager } from "../src/browser/manager.js";
import { ChatGPTProvider } from "../src/providers/chatgpt/provider.js";
import type { ProviderEvent } from "../src/providers/types.js";

const installed = listInstalled().length > 0;
if (!installed && process.env.FERRYMAN_REQUIRE_BROWSER === "1") {
  throw new Error("FERRYMAN_REQUIRE_BROWSER=1 but Camoufox is not installed (run `npx camoufox fetch`).");
}

/** Fake chat page. With ?flaky its send button ignores the first click (not hydrated yet). */
const PAGE = `<!doctype html><title>Fake ChatGPT</title>
<textarea name="prompt"></textarea>
<button data-testid="send-button" aria-label="Send message">Send</button>
<script>
  let clicks = 0;
  const flaky = location.search.includes("flaky");
  document.querySelector("button").addEventListener("click", async () => {
    clicks++;
    if (flaky && clicks === 1) return;
    const box = document.querySelector("textarea");
    const prompt = box.value;
    box.value = "";
    await fetch("/unauth-mweb/conversation/updates?x=1", { method: "POST", body: prompt });
  });
</script>`;

const line = (o: object) => JSON.stringify({ version: 2, ...o }) + "\n";
const content = (rev: number, fallbackMarkdown: string | undefined, status = "streaming") =>
  line({ type: "content", messageId: "m1", revision: rev, mode: rev === 1 ? "replace" : "append", markdown: "", ...(fallbackMarkdown === undefined ? {} : { dil: { fallbackMarkdown } }), status });

describe("ChatGPTProvider against a fake chatgpt.com", { skip: !installed && "Camoufox not installed", timeout: 120_000 }, () => {
  let server: Server;
  let base: string;
  const prompts: string[] = [];
  const manager = new BrowserManager({ headless: true });

  before(async () => {
    server = createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/unauth-mweb/conversation/updates")) {
        let body = "";
        req.on("data", (d) => (body += d)).on("end", () => {
          prompts.push(body);
          res.writeHead(200, { "content-type": "application/vnd.openai.conversation-source+ndjson" });
          res.write(line({ type: "control", detail: { kind: "started" } }));
          res.write(content(1, "Hello"));
          res.write(content(2, "Hello from the fake\\!"));
          res.end(content(3, undefined, "complete") + line({ type: "end" }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await manager.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const ask = async (provider: ChatGPTProvider, text: string) => {
    const events: ProviderEvent[] = [];
    for await (const e of provider.chat({ model: "chatgpt", messages: [{ role: "user", content: text }], signal: new AbortController().signal })) {
      events.push(e);
    }
    return events;
  };

  it("sends the prompt and streams the reply", async () => {
    const provider = new ChatGPTProvider(manager, { url: base });
    const events = await ask(provider, "hi there");
    assert.equal(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join(""), "Hello from the fake!");
    assert.deepEqual(events.at(-1), { type: "finish", reason: "stop" });
    assert.equal(prompts.at(-1), "hi there");
  });

  it("clicks send again when the first click is ignored, without sending twice", async () => {
    const provider = new ChatGPTProvider(manager, { url: `${base}?flaky`, timeouts: { resend: 1_000 } });
    const before = prompts.length;
    const events = await ask(provider, "second try");
    assert.equal(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join(""), "Hello from the fake!");
    assert.deepEqual(prompts.slice(before), ["second try"], "sent exactly once");
  });
});
