/**
 * Integration test: drives a real headless Camoufox against a local page.
 * Skipped when Camoufox isn't installed, unless FERRYMAN_REQUIRE_BROWSER=1
 * (set in CI) turns the skip into a failure.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { listInstalled } from "camoufox";
import { BrowserManager, DESKTOP_VIEWPORT } from "../src/browser/manager.js";

const installed = listInstalled().length > 0;
const required = process.env.FERRYMAN_REQUIRE_BROWSER === "1";
if (!installed && required) throw new Error("FERRYMAN_REQUIRE_BROWSER=1 but Camoufox is not installed (run `npx camoufox fetch`).");

const PAGE = `<!doctype html><title>Ferryman test</title>
<textarea name="prompt"></textarea><button id="send">Send</button><div id="out"></div>
<script>
  send.onclick = () => { out.textContent = "echo:" + document.querySelector("textarea").value; };
  localStorage.setItem("visits", String(Number(localStorage.getItem("visits") ?? 0) + 1));
</script>`;

describe("Camoufox (real browser)", { skip: !installed && "Camoufox not installed", timeout: 120_000 }, () => {
  let server: Server;
  let url: string;
  const manager = new BrowserManager({ headless: true });

  before(async () => {
    server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await manager.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it("loads a page and interacts with it headlessly", async () => {
    const { page, close } = await manager.newSession();
    try {
      await page.goto(url);
      assert.equal(await page.title(), "Ferryman test");
      assert.deepEqual(page.viewportSize(), DESKTOP_VIEWPORT);
      await page.locator("textarea[name=prompt]").fill("hello");
      await page.locator("#send").click();
      assert.equal(await page.locator("#out").textContent(), "echo:hello");
    } finally {
      await close();
    }
  });

  it("gives each session fresh storage", async () => {
    for (let i = 0; i < 2; i++) {
      const { page, close } = await manager.newSession();
      try {
        await page.goto(url);
        assert.equal(await page.evaluate(() => localStorage.getItem("visits")), "1");
      } finally {
        await close();
      }
    }
  });
});
