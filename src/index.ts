#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { BrowserManager } from "./browser/manager.js";
import { ConfigError, HELP, parseConfig } from "./config.js";
import { ChatGPTProvider } from "./providers/chatgpt/provider.js";
import { EchoProvider } from "./providers/echo.js";
import { ZaiProvider } from "./providers/zai/provider.js";
import { ProviderRegistry } from "./providers/registry.js";
import { createApp } from "./server.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

function main(): void {
  let parsed;
  try {
    parsed = parseConfig(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`ferryman: ${err.message}\n\n${HELP}`);
      process.exit(2);
    }
    throw err;
  }
  if (parsed.kind === "help") return void console.log(HELP);
  if (parsed.kind === "version") return void console.log(pkg.version);

  const { host, port, headless } = parsed.config;
  const browser = new BrowserManager({ headless });
  const registry = new ProviderRegistry().register(new EchoProvider()).register(new ChatGPTProvider(browser)).register(new ZaiProvider(browser));
  const app = createApp(registry);

  const server = serve({ fetch: app.fetch, hostname: host, port }, (info: AddressInfo) => {
    const shownHost = info.family === "IPv6" ? `[${info.address}]` : info.address;
    console.log(`Ferryman v${pkg.version} listening on http://${shownHost}:${info.port}/v1`);
    console.log(`Models: ${registry.models().map((m) => m.id).join(", ")}`);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") console.error(`ferryman: ${host}:${port} is already in use. Pick another with --port.`);
    else console.error(`ferryman: ${err.message}`);
    process.exit(1);
  });

  let closing = false;
  const shutdown = () => {
    if (closing) process.exit(1); // second Ctrl+C forces exit
    closing = true;
    console.log("\nShutting down...");
    server.close();
    void registry
      .close()
      .then(() => browser.close())
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
}

main();
