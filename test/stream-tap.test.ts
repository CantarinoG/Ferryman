/**
 * Integration test: taps a page's streaming fetch() in real headless Camoufox.
 * Skipped when Camoufox isn't installed, unless FERRYMAN_REQUIRE_BROWSER=1.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { listInstalled } from "camoufox";
import { BrowserManager } from "../src/browser/manager.js";
import { tapResponseStreams, type TapEvent } from "../src/browser/stream-tap.js";

const installed = listInstalled().length > 0;
if (!installed && process.env.FERRYMAN_REQUIRE_BROWSER === "1") {
  throw new Error("FERRYMAN_REQUIRE_BROWSER=1 but Camoufox is not installed (run `npx camoufox fetch`).");
}

const PAGE = `<!doctype html><title>tap</title><div id="out"></div><script>
  window.run = async () => {
    const res = await fetch("/api/conversation?x=1", { method: "POST" });
    document.getElementById("out").textContent = await res.text();
    await fetch("/api/other");
  };
</script>`;

describe("tapResponseStreams (real browser)", { skip: !installed && "Camoufox not installed", timeout: 120_000 }, () => {
  let server: Server;
  let url: string;
  let releaseLast!: () => void;
  const manager = new BrowserManager({ headless: true });

  before(async () => {
    server = createServer((req, res) => {
      if (req.url?.startsWith("/api/conversation")) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write('{"n":1}\n{"n":2}\n');
        // Hold the last line until the test has seen the first two.
        releaseLast = () => res.end('{"n":3}');
      } else if (req.url === "/api/other") {
        res.writeHead(200, { "content-type": "text/plain" }).end("not tapped\n");
      } else {
        res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await manager.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("delivers matching stream lines live without disturbing the page", async () => {
    const { page, close } = await manager.newSession();
    try {
      const events: TapEvent[] = [];
      let onEvent = () => {};
      await tapResponseStreams(page, /\/api\/conversation(\?|$)/, (e) => {
        events.push(e);
        onEvent();
      });
      const waitFor = (pred: () => boolean) =>
        new Promise<void>((resolve) => {
          if (pred()) return resolve();
          onEvent = () => pred() && resolve();
        });

      await page.goto(url);
      const done = page.evaluate("mw:window.run()");

      await waitFor(() => events.filter((e) => e.kind === "line").length === 2);
      assert.equal(events.some((e) => e.kind === "close"), false, "lines arrive before the stream ends");
      releaseLast();
      await waitFor(() => events.some((e) => e.kind === "close"));
      await done;

      assert.deepEqual(
        events.map((e) => (e.kind === "line" ? e.line : e.kind)),
        ["open", '{"n":1}', '{"n":2}', '{"n":3}', "close"],
      );
      const open = events[0];
      assert.ok(open?.kind === "open" && open.status === 200 && open.url.includes("/api/conversation"));
      assert.equal(await page.locator("#out").textContent(), '{"n":1}\n{"n":2}\n{"n":3}', "page still gets the full body");
    } finally {
      await close();
    }
  });

  it("reuses its tap when a page is tapped again, so each line arrives once", async () => {
    const { page, close } = await manager.newSession();
    try {
      const first: TapEvent[] = [];
      const second: TapEvent[] = [];
      const pattern = /\/api\/conversation(\?|$)/;
      await tapResponseStreams(page, pattern, (e) => first.push(e));
      await tapResponseStreams(page, pattern, (e) => second.push(e));
      await page.goto(url);
      const done = page.evaluate("mw:window.run()");
      const until = async (pred: () => boolean) => {
        while (!pred()) await new Promise((r) => setTimeout(r, 50));
      };
      await until(() => second.filter((e) => e.kind === "line").length + first.filter((e) => e.kind === "line").length >= 2);
      releaseLast();
      await done;
      await until(() => second.some((e) => e.kind === "close") || first.some((e) => e.kind === "close"));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(first.length, 0, "the old listener is replaced");
      assert.deepEqual(second.map((e) => (e.kind === "line" ? e.line : e.kind)), ["open", '{"n":1}', '{"n":2}', '{"n":3}', "close"]);
    } finally {
      await close();
    }
  });
});
