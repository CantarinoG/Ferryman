import { messageText } from "../openai/types.js";
import type { ModelInfo, Provider, ProviderEvent, ProviderRequest } from "./types.js";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/**
 * Dummy provider that replies with the last user message, streamed word by word.
 * Useful to test the bridge end-to-end without touching any real website.
 */
export class EchoProvider implements Provider {
  readonly id = "echo";

  constructor(private readonly delayMs = 30) {}

  models(): ModelInfo[] {
    return [{ id: "echo", ownedBy: "ferryman" }];
  }

  async *chat({ messages, signal }: ProviderRequest): AsyncIterable<ProviderEvent> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const text = lastUser ? messageText(lastUser) : "";
    const reply = text ? `Echo: ${text}` : "Echo: (no user message)";

    for (const piece of reply.split(/(?<=\s)/)) {
      if (signal.aborted) return;
      yield { type: "text", text: piece };
      await sleep(this.delayMs, signal);
    }
    yield { type: "finish", reason: "stop" };
  }
}
