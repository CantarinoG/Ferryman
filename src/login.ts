import { camoufoxProfileLauncher, profileDir, type ProfileLauncher } from "./browser/manager.js";
import type { WebChatSite } from "./providers/web-chat.js";

/**
 * `ferryman login <site>`: opens a visible browser on the site's saved
 * profile so the user can sign in, and returns once they close the window.
 * Ferryman must not be running at the same time (a profile can only be open
 * in one browser).
 */
export async function login(site: WebChatSite, launch: ProfileLauncher = camoufoxProfileLauncher): Promise<void> {
  const dir = profileDir(site.id);
  console.log(`Opening ${site.name} with the profile in ${dir}`);
  console.log("Sign in in the browser window, then close the window.");
  const ctx = await launch({ headless: false, profileDir: dir });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});

  await new Promise<void>((resolve) => {
    ctx.on("close", () => resolve());
    // Closing the window doesn't always emit "close"; poll too. Navigations make
    // single checks fail, so require several failures in a row.
    let misses = 0;
    const timer = setInterval(() => {
      const pages = ctx.pages();
      const alive = pages.length === 0 ? Promise.resolve(false) : Promise.any(pages.map((p) => p.evaluate("1"))).then(() => true, () => false);
      void alive.then((ok) => {
        misses = ok ? 0 : misses + 1;
        if (misses >= 5) {
          clearInterval(timer);
          resolve();
        }
      });
    }, 2000);
    ctx.on("close", () => clearInterval(timer));
  });
  await ctx.close().catch(() => {});
  console.log(`Saved. Start Ferryman and use the "${site.id}" model.`);
}
