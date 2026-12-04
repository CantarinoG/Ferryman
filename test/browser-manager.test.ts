import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { Browser, BrowserContext } from "playwright-core";
import { BrowserManager, DESKTOP_VIEWPORT, profileDir, type Launcher, type ProfileLauncher } from "../src/browser/manager.js";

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

/** Minimal stand-in for a persistent (saved-profile) Playwright BrowserContext. */
interface FakePage {
  closed: boolean;
  viewport: unknown;
  url: string;
}

/** A persistent browser: like the real one, it starts with one blank page. */
class FakeProfileContext extends EventEmitter {
  closed = false;
  /** Quit without emitting "close", like a browser whose window was shut. */
  dead = false;
  opened: FakePage[] = [];
  #handles = new Map<FakePage, object>();
  constructor() {
    super();
    this.#open();
  }
  #open() {
    const p: FakePage = { closed: false, viewport: null, url: "about:blank" };
    this.opened.push(p);
    const handle = {
      setViewportSize: async (v: unknown) => void (p.viewport = v),
      close: async () => void (p.closed = true),
      isClosed: () => p.closed,
      url: () => p.url,
      goto: async (url: string) => void (p.url = url),
      bringToFront: async () => {},
    };
    this.#handles.set(p, handle);
    return handle;
  }
  pages() {
    if (this.dead) return [];
    return this.opened.filter((p) => !p.closed).map((p) => this.#handles.get(p));
  }
  async newPage() {
    if (this.dead) throw new Error("Target page, context or browser has been closed");
    return this.#open();
  }
  async close() {
    this.closed = true;
    this.emit("close");
  }
}

function fakeProfileLauncher() {
  const launched: Array<{ dir: string; ctx: FakeProfileContext }> = [];
  const launch: ProfileLauncher = async ({ profileDir: dir }) => {
    const ctx = new FakeProfileContext();
    launched.push({ dir, ctx });
    return ctx as unknown as BrowserContext;
  };
  return { launch, launched };
}

describe("BrowserManager saved profiles", () => {
  it("runs one browser per profile and gives each session its own tab", async () => {
    const f = fakeLauncher();
    const p = fakeProfileLauncher();
    const m = new BrowserManager({ headless: true }, f.launch, p.launch);
    const [a, b] = await Promise.all([m.newSession({ profile: "/x/qwen" }), m.newSession({ profile: "/x/qwen" })]);
    await m.newSession({ profile: "/x/other" });
    assert.deepEqual(p.launched.map((l) => l.dir), ["/x/qwen", "/x/other"]);
    assert.equal(f.calls(), 0, "the plain browser is not started for profile sessions");
    const qwen = p.launched[0]!.ctx;
    assert.equal(qwen.opened.length, 2, "the first session uses the browser's own blank page");
    assert.deepEqual(qwen.opened[0]!.viewport, DESKTOP_VIEWPORT);
    await a.close();
    assert.equal(qwen.opened.filter((pg) => pg.closed).length, 1, "closing a session closes only its tab");
    assert.equal(qwen.closed, false);
    void b;
  });

  it("keeps one window per profile: reuses the blank page and blanks the last page instead of closing it", async () => {
    const p = fakeProfileLauncher();
    const m = new BrowserManager({ headless: false }, fakeLauncher().launch, p.launch);
    const first = await m.newSession({ profile: "/x/qwen" });
    const ctx = p.launched[0]!.ctx;
    await first.page.goto("https://chat.example/");
    await first.close();
    assert.equal(ctx.opened.length, 1, "no second window was opened");
    assert.equal(ctx.opened[0]!.closed, false, "the only page stays open");
    assert.equal(ctx.opened[0]!.url, "about:blank");
    await m.newSession({ profile: "/x/qwen" });
    assert.equal(ctx.opened.length, 1, "the next session reuses it");
  });

  it("relaunches a profile browser that was closed, and closes all on shutdown", async () => {
    const p = fakeProfileLauncher();
    const m = new BrowserManager({ headless: true }, fakeLauncher().launch, p.launch);
    await m.newSession({ profile: "/x/qwen" });
    await p.launched[0]!.ctx.close();
    await m.newSession({ profile: "/x/qwen" });
    assert.equal(p.launched.length, 2);
    await m.close();
    assert.equal(p.launched[1]!.ctx.closed, true);
  });

  it("discarding a session closes its page but keeps the browser up with a fresh blank page", async () => {
    const p = fakeProfileLauncher();
    const m = new BrowserManager({ headless: false }, fakeLauncher().launch, p.launch);
    const s = await m.newSession({ profile: "/x/qwen" });
    const ctx = p.launched[0]!.ctx;
    await s.page.goto("https://chat.example/");
    await s.close({ discard: true });
    assert.equal(ctx.opened[0]!.closed, true, "the cancelled page is closed");
    assert.equal(ctx.opened.length, 2);
    assert.equal(ctx.opened[1]!.closed, false, "a blank page keeps the browser up");
    await s.close();
    assert.equal(ctx.opened.length, 2, "closing again does nothing");
    await m.newSession({ profile: "/x/qwen" });
    assert.equal(ctx.opened.length, 2, "the next session reuses the blank page");
  });

  it("starts a fresh browser when the old one quit without saying so", async () => {
    const p = fakeProfileLauncher();
    const m = new BrowserManager({ headless: false }, fakeLauncher().launch, p.launch);
    await (await m.newSession({ profile: "/x/qwen" })).close();
    p.launched[0]!.ctx.dead = true;
    await m.newSession({ profile: "/x/qwen" });
    assert.equal(p.launched.length, 2);
    assert.equal(p.launched[1]!.ctx.opened.length, 1);
  });

  it("keeps profiles in FERRYMAN_PROFILES or the Ferryman folder", () => {
    assert.equal(profileDir("qwen", { FERRYMAN_PROFILES: "/data/profiles/" }), "/data/profiles/qwen");
    assert.match(profileDir("qwen", {}).replaceAll("\\", "/"), /\/profiles\/qwen$/);
  });
});
