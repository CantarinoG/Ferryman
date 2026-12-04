import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright-core";

export interface BrowserOptions {
  /** Run without a visible window. */
  headless: boolean;
}

/** Starts a browser. Swappable so tests can use a fake or a different engine. */
export type Launcher = (options: BrowserOptions) => Promise<Browser>;

/** Starts a browser on a saved profile (cookies, logins). Swappable like Launcher. */
export type ProfileLauncher = (options: BrowserOptions & { profileDir: string }) => Promise<BrowserContext>;

/**
 * Where saved login profiles live: FERRYMAN_PROFILES, or `profiles/` in the
 * Ferryman folder (git-ignored). One subfolder per site.
 */
export function profileDir(site: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.FERRYMAN_PROFILES || fileURLToPath(new URL("../../profiles/", import.meta.url));
  return `${root.replace(/[\\/]+$/, "")}/${site}`;
}

/** Desktop-sized viewport: smaller windows get mobile layouts on most chat sites. */
export const DESKTOP_VIEWPORT = { width: 1366, height: 900 } as const;

export class BrowserNotInstalledError extends Error {
  constructor() {
    super("The Camoufox browser is not installed. Run `npx camoufox fetch` in the Ferryman folder, then try again.");
    this.name = "BrowserNotInstalledError";
  }
}

/**
 * Launches Camoufox (anti-detect Firefox). Refuses to start if the browser
 * isn't installed yet: the camoufox package would otherwise silently download
 * it on first launch, stalling the request for minutes.
 */
export const camoufoxLauncher: Launcher = async ({ headless }) => {
  // Imported lazily so commands that never need a browser stay fast.
  const { Camoufox, listInstalled } = await import("camoufox");
  if (listInstalled().length === 0) throw new BrowserNotInstalledError();
  // main_world_eval lets init scripts prefixed with "mw:" run in the page's own
  // JS world (needed to observe its fetch() streams, see stream-tap.ts).
  return Camoufox({ headless, main_world_eval: true });
};

/** Like camoufoxLauncher, but keeps cookies and logins in `profileDir`. */
export const camoufoxProfileLauncher: ProfileLauncher = async ({ headless, profileDir }) => {
  const { Camoufox, listInstalled } = await import("camoufox");
  if (listInstalled().length === 0) throw new BrowserNotInstalledError();
  return Camoufox({ headless, main_world_eval: true, persistent_context: true, user_data_dir: profileDir });
};

/** An isolated browser context (own cookies/storage) with one page. */
export interface Session {
  page: Page;
  /**
   * Ends the session. `discard` closes its page even when it could be kept
   * for reuse, so anything still running on it stops at once (e.g. when the
   * request was cancelled).
   */
  close(options?: { discard?: boolean }): Promise<void>;
}

/**
 * Owns a single long-lived browser, started lazily on first use and shared by
 * all providers. Every session gets a fresh context, so requests never share
 * cookies or conversation state. If the browser crashes it is relaunched on
 * the next request.
 */
export class BrowserManager {
  #browser: Promise<Browser> | null = null;
  /** One running browser per saved profile, keyed by profile folder. */
  #profiles = new Map<string, Promise<BrowserContext>>();
  /** Profile pages handed out to sessions and not yet closed. */
  #busy = new WeakSet<Page>();
  #closed = false;

  constructor(
    private readonly options: BrowserOptions,
    private readonly launch: Launcher = camoufoxLauncher,
    private readonly launchProfile: ProfileLauncher = camoufoxProfileLauncher,
  ) {}

  /** Whether a browser is currently running or starting. */
  get active(): boolean {
    return this.#browser !== null;
  }

  /**
   * A session in a fresh, empty context, or, with `profile`, a new tab in the
   * browser running that saved profile (so it shares its logins).
   */
  async newSession(options: { profile?: string } = {}): Promise<Session> {
    if (options.profile) return this.#profileSession(options.profile);
    const browser = await this.#getBrowser();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    try {
      const page = await context.newPage();
      return { page, close: () => context.close().catch(() => {}) };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const pending = this.#browser;
    this.#browser = null;
    const profiles = [...this.#profiles.values()];
    this.#profiles.clear();
    await Promise.all([
      pending?.then((b) => b.close()).catch(() => {}),
      ...profiles.map((p) => p.then((ctx) => ctx.close()).catch(() => {})),
    ]);
  }

  async #profileSession(dir: string): Promise<Session> {
    if (this.#closed) throw new Error("Browser manager is closed.");
    try {
      return await this.#openProfilePage(dir, await this.#profileContext(dir));
    } catch (err) {
      if (this.#closed) throw err;
      // The browser may have quit without saying so (e.g. its window was
      // closed): forget it and start a fresh one.
      const stale = this.#profiles.get(dir);
      this.#profiles.delete(dir);
      void stale?.then((ctx) => ctx.close()).catch(() => {});
      return this.#openProfilePage(dir, await this.#profileContext(dir));
    }
  }

  #profileContext(dir: string): Promise<BrowserContext> {
    let launching = this.#profiles.get(dir);
    if (!launching) {
      const started = this.launchProfile({ ...this.options, profileDir: dir }).then((ctx) => {
        ctx.on("close", () => {
          if (this.#profiles.get(dir) === started) this.#profiles.delete(dir);
        });
        return ctx;
      });
      started.catch(() => {
        if (this.#profiles.get(dir) === started) this.#profiles.delete(dir);
      });
      this.#profiles.set(dir, started);
      launching = started;
    }
    return launching;
  }

  async #openProfilePage(_dir: string, ctx: BrowserContext): Promise<Session> {
    // A persistent browser opens with a blank page (a window, when headed).
    // Use a free blank page before opening another, so there's one window.
    const free = ctx.pages().find((p) => !this.#busy.has(p) && !p.isClosed() && p.url() === "about:blank");
    const page = free ?? (await withTimeout(ctx.newPage(), 15_000, "opening a browser page"));
    this.#busy.add(page);
    let ended = false;
    const close = async ({ discard = false }: { discard?: boolean } = {}) => {
      if (ended) return;
      ended = true;
      this.#busy.delete(page);
      // Closing the last page would close the window and quit the browser.
      const last = ctx.pages().filter((p) => !p.isClosed()).length <= 1;
      if (last && !discard) {
        // Blank it for reuse (and leave it as is if that fails).
        await page.goto("about:blank").catch(() => {});
        return;
      }
      // Open a fresh blank page first, so the browser stays up.
      if (last) await withTimeout(ctx.newPage(), 15_000, "opening a browser page").catch(() => {});
      await page.close().catch(() => {});
    };
    try {
      await withTimeout(page.setViewportSize(DESKTOP_VIEWPORT), 15_000, "setting up the browser page");
      // When headed, show the window: Firefox won't open file dialogs for a window in the background.
      if (!this.options.headless) await page.bringToFront().catch(() => {});
      return { page, close };
    } catch (err) {
      this.#busy.delete(page);
      await page.close().catch(() => {});
      throw err;
    }
  }

  #getBrowser(): Promise<Browser> {
    if (this.#closed) return Promise.reject(new Error("Browser manager is closed."));
    if (!this.#browser) {
      const launching = this.launch(this.options).then((browser) => {
        browser.on("disconnected", () => {
          if (this.#browser === launching) this.#browser = null;
        });
        return browser;
      });
      // Forget failed launches so the next request retries.
      launching.catch(() => {
        if (this.#browser === launching) this.#browser = null;
      });
      this.#browser = launching;
    }
    return this.#browser;
  }
}

/** Rejects if `promise` takes longer than `ms` (a browser that quit can leave calls hanging). */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out ${what}.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
