import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";

export type TapEvent =
  | { kind: "open"; url: string; status: number }
  | { kind: "line"; line: string }
  | { kind: "close" }
  | { kind: "error"; message: string };

/**
 * Runs in the page's main world (Camoufox `mw:` init script). Wraps
 * window.fetch so that responses whose URL matches the pattern are tee'd:
 * the page reads one branch as usual, the other is split into lines and
 * dispatched as DOM events. It must never break the page's own request, so
 * every failure falls back to returning the original response.
 */
const mainWorldScript = (eventName: string, pattern: string, flags: string) => `(() => {
  const re = new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(flags)});
  const emit = (event) => {
    try { document.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)}, { detail: JSON.stringify(event) })); } catch {}
  };
  const original = window.fetch;
  const wrapped = async function (...args) {
    const response = await original.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      if (!re.test(url) || !response.body) return response;
      const [forPage, forTap] = response.body.tee();
      emit({ kind: "open", url, status: response.status });
      (async () => {
        const reader = forTap.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let i;
          while ((i = buffer.indexOf("\\n")) >= 0) {
            const line = buffer.slice(0, i).replace(/\\r$/, "");
            buffer = buffer.slice(i + 1);
            if (line.trim()) emit({ kind: "line", line });
          }
        }
        if (buffer.trim()) emit({ kind: "line", line: buffer });
        emit({ kind: "close" });
      })().catch((err) => emit({ kind: "error", message: String(err) }));
      return new Response(forPage, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (err) {
      emit({ kind: "error", message: String(err) });
      return response;
    }
  };
  try { Object.defineProperty(wrapped, "name", { value: "fetch" }); } catch {}
  window.fetch = wrapped;
})();`;

/** Runs in the isolated world, where Playwright bindings live: forwards DOM events to Node. */
const isolatedWorldScript = (eventName: string, binding: string) => `
document.addEventListener(${JSON.stringify(eventName)}, (e) => {
  try { window[${JSON.stringify(binding)}](e.detail); } catch {}
});`;

/**
 * Streams the bodies of the page's fetch() responses matching `urlPattern` to
 * Node, line by line, as they arrive. Must be installed before navigation.
 *
 * Requires a Camoufox browser launched with `main_world_eval: true`.
 */
/** Taps already installed, per page and URL pattern, with the current listener. */
const installed = new WeakMap<Page, Map<string, { onEvent: (event: TapEvent) => void }>>();

export async function tapResponseStreams(page: Page, urlPattern: RegExp, onEvent: (event: TapEvent) => void): Promise<void> {
  // A page reused for another request keeps its scripts: switch the listener
  // instead of stacking a second tap.
  const key = `${urlPattern.source}/${urlPattern.flags}`;
  let taps = installed.get(page);
  if (!taps) installed.set(page, (taps = new Map()));
  const existing = taps.get(key);
  if (existing) {
    existing.onEvent = onEvent;
    return;
  }
  const tap = { onEvent };
  taps.set(key, tap);
  onEvent = (event) => tap.onEvent(event);

  const id = randomBytes(6).toString("hex");
  const eventName = `ferryman-${id}`;
  const binding = `__ferryman_${id}`;

  try {
    await install(page, urlPattern, eventName, binding, onEvent);
  } catch (err) {
    taps.delete(key);
    throw err;
  }
}

async function install(page: Page, urlPattern: RegExp, eventName: string, binding: string, onEvent: (event: TapEvent) => void): Promise<void> {
  await page.exposeBinding(binding, (_source, detail: unknown) => {
    try {
      onEvent(JSON.parse(String(detail)) as TapEvent);
    } catch {
      // Ignore malformed events from the page.
    }
  });
  await page.addInitScript(isolatedWorldScript(eventName, binding));
  await page.addInitScript(`mw:${mainWorldScript(eventName, urlPattern.source, urlPattern.flags)}`);
}
