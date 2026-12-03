import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { Browser } from "playwright-core";
import { BrowserManager, DESKTOP_VIEWPORT, type Launcher } from "../src/browser/manager.js";

/** Minimal stand-in for a Playwright Browser. */
class FakeBrowser extends EventEmitter {
  closed = false;
  contexts: Array<{ options: unknown; closed: boolean }> = [];

  async newContext(options: unknown) {
    const ctx = { options, closed: false };
    this.contexts.push(ctx);
    return {
      newPage: async () => ({ fake: "page" }),
      close: async () => void (ctx.closed = true),
    };
  }

  async close() {
    this.closed = true;
    this.emit("disconnected");
  }

  crash() {
    this.emit("disconnected");
  }
}

function fakeLauncher(opts: { failFirst?: boolean } = {}) {
  const browsers: FakeBrowser[] = [];
  let calls = 0;
  const launch: Launcher = async () => {
    calls++;
    if (opts.failFirst && calls === 1) throw new Error("boom");
    const b = new FakeBrowser();
    browsers.push(b);
    return b as unknown as Browser;
  };
  return { launch, browsers, calls: () => calls };
}

describe("BrowserManager", () => {
  it("does not launch until a session is requested", () => {
    const f = fakeLauncher();
    const m = new BrowserManager({ headless: true }, f.launch);
    assert.equal(f.calls(), 0);
    assert.equal(m.active, false);
  });

  it("reuses one browser and isolates sessions in separate contexts", async () => {
    const f = fakeLauncher();
    const m = new BrowserManager({ headless: true }, f.launch);
    const [a, b] = await Promise.all([m.newSession(), m.newSession()]);
    assert.equal(f.calls(), 1, "concurrent requests share one launch");
    const browser = f.browsers[0]!;
    assert.equal(browser.contexts.length, 2);
    assert.deepEqual(browser.contexts[0]?.options, { viewport: DESKTOP_VIEWPORT });

    await a.close();
    assert.equal(browser.contexts[0]?.closed, true);
    assert.equal(browser.contexts[1]?.closed, false);
    await b.close();
  });

  it("relaunches after the browser disconnects", async () => {
    const f = fakeLauncher();
    const m = new BrowserManager({ headless: true }, f.launch);
    await m.newSession();
    f.browsers[0]!.crash();
    assert.equal(m.active, false);
    await m.newSession();
    assert.equal(f.calls(), 2);
  });

  it("retries after a failed launch", async () => {
    const f = fakeLauncher({ failFirst: true });
    const m = new BrowserManager({ headless: true }, f.launch);
    await assert.rejects(m.newSession(), /boom/);
    await m.newSession();
    assert.equal(f.calls(), 2);
  });

  it("closes the browser and refuses new sessions afterwards", async () => {
    const f = fakeLauncher();
    const m = new BrowserManager({ headless: true }, f.launch);
    await m.newSession();
    await m.close();
    assert.equal(f.browsers[0]!.closed, true);
    assert.equal(m.active, false);
    await assert.rejects(m.newSession(), /closed/);
  });

  it("close() is a no-op when nothing was launched", async () => {
    const f = fakeLauncher();
    await new BrowserManager({ headless: true }, f.launch).close();
    assert.equal(f.calls(), 0);
  });
});
