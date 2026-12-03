import type { ProviderEvent } from "../providers/types.js";

/** Replies longer than this are treated as real answers and streamed right away. */
export const GUARD_WINDOW = 400;

const REFUSAL = /\b(can['’]?t|cannot|can not|unable to|not able to|couldn['’]?t|could not|don['’]?t have (?:access|the ability)|no access)\b/i;
const TOOLISH = /\b(tools?|files?|access|execute|run|bridge|command|create|write|read|edit|interface|environment|system)\b/i;
const FAKED = /^\W*(?:\(done\)\s*)?(?:i['’]?ve |i have )?(?:created|wrote|written|updated|saved|edited|deleted|removed|ran|executed|added|modified|renamed|moved|installed|done)\b/i;

/**
 * Does a short, tool-less reply look like the model refusing to use its tools
 * ("I can't access files") or pretending it already did ("Created hello.txt")?
 */
export function looksLikeToolRefusal(text: string): boolean {
  const reply = text.trim();
  if (!reply || reply.length > GUARD_WINDOW) return false;
  return (REFUSAL.test(reply) && TOOLISH.test(reply)) || FAKED.test(reply);
}

/**
 * Runs `attempt` and, if the complete reply is short, calls no tool and
 * `shouldRetry` says it's a refusal, discards it and tries again (up to
 * `maxAttempts`). The start of each reply is held back until a tool call
 * appears or the text passes GUARD_WINDOW characters, so discarded replies
 * never reach the client; anything longer streams normally.
 */
export async function* retryRefusals(
  attempt: () => AsyncIterable<ProviderEvent>,
  options: { maxAttempts: number; shouldRetry?: (text: string) => boolean; onRetry?: (text: string, next: number) => void },
): AsyncGenerator<ProviderEvent> {
  const shouldRetry = options.shouldRetry ?? looksLikeToolRefusal;
  for (let n = 1; ; n++) {
    const held: ProviderEvent[] = [];
    let text = "";
    let committed = false;

    for await (const event of attempt()) {
      if (committed) {
        yield event;
        continue;
      }
      held.push(event);
      if (event.type === "text") text += event.text;
      if (event.type === "tool_call" || text.length > GUARD_WINDOW) {
        committed = true;
        yield* held;
      }
    }
    if (committed) return;
    if (n < options.maxAttempts && shouldRetry(text)) {
      options.onRetry?.(text, n + 1);
      continue;
    }
    yield* held;
    return;
  }
}
