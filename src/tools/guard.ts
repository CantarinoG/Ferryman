import type { ProviderEvent } from "../providers/types.js";

/** Replies longer than this are treated as real answers and streamed right away. */
export const GUARD_WINDOW = 400;

const REFUSAL = /\b(can['’]?t|cannot|can not|unable to|not able to|couldn['’]?t|could not|don['’]?t have (?:access|the ability)|no access)\b/i;
const TOOLISH = /\b(tools?|files?|access|execute|run|bridge|command|create|write|read|edit|interface|environment|system)\b/i;
const FAKED = /^\W*(?:\(done\)\s*)?(?:i['’]?ve |i have )?(?:created|wrote|written|updated|saved|edited|deleted|removed|ran|executed|added|modified|renamed|moved|installed|done)\b/i;
/** A final sentence stating what the model is about to do ("I'll read X."). */
const ANNOUNCED =
  /(?:^|[.!?:]\s+|\n\s*)(?:(?:now|next|first|then|so|ok(?:ay)?),?\s+)?(?:i['’]?ll|i will|i['’]?m going to|i am going to|let me|let['’]?s|i need to|i['’]?m now going to)\s+(?!know\b)(?:[^.!?:\n]|[.!?:](?=\S))*[.:…]?\s*$/i;
// Punctuation only ends a sentence when followed by whitespace, so file names
// like BACKLOG.md don't cut the sentence short.

export type FailedReply = "refusal" | "faked" | "announced";

/**
 * Classifies a short reply that called no tool. `newTurn` is true when the
 * model was answering a fresh user message; after a tool result, statements
 * like "Created hello.txt" or "I couldn't find the file" are legitimate, so
 * only announcements count there.
 */
export function classifyToollessReply(text: string, newTurn: boolean): FailedReply | null {
  const reply = text.trim();
  if (!reply || reply.length > GUARD_WINDOW) return null;
  if (ANNOUNCED.test(reply)) return "announced";
  if (!newTurn) return null;
  if (REFUSAL.test(reply) && TOOLISH.test(reply)) return "refusal";
  if (FAKED.test(reply)) return "faked";
  return null;
}

/** A note appended to the prompt on retry, telling the model what went wrong. */
export function retryNudge(reason: FailedReply, previous: string, toolCallTag: string): string {
  const quoted = JSON.stringify(previous.trim().slice(0, 300));
  const problem = {
    announced: "only announced the next step without actually calling the tool",
    refusal: "claimed you can't use the tools, but they do work through my bridge",
    faked: "claimed the work was done without calling any tool, so nothing actually happened",
  }[reason];
  return `Note: your previous reply to this was ${quoted}. It ${problem}. Reply again, and this time include the \`${toolCallTag}\` block(s) for the next step in the reply itself.`;
}

export interface RetryOptions {
  maxAttempts: number;
  /** Why the complete, tool-less reply should be retried, or null to accept it. */
  check: (text: string) => FailedReply | null;
  onRetry?: (reason: FailedReply, text: string, next: number) => void;
}

/**
 * Runs `attempt` and, if the complete reply is short, calls no tool and
 * `check` flags it, discards it and tries again (up to `maxAttempts`), passing
 * the failed reply so the next attempt can correct it. The start of each reply
 * is held back until a tool call appears or the text passes GUARD_WINDOW
 * characters, so discarded replies never reach the client; anything longer
 * streams normally.
 */
export async function* retryFailedReplies(
  attempt: (previous: { reason: FailedReply; text: string } | null) => AsyncIterable<ProviderEvent>,
  options: RetryOptions,
): AsyncGenerator<ProviderEvent> {
  let previous: { reason: FailedReply; text: string } | null = null;
  for (let n = 1; ; n++) {
    const held: ProviderEvent[] = [];
    let text = "";
    let committed = false;

    for await (const event of attempt(previous)) {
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
    const reason = n < options.maxAttempts ? options.check(text) : null;
    if (reason) {
      options.onRetry?.(reason, text, n + 1);
      previous = { reason, text };
      continue;
    }
    yield* held;
    return;
  }
}
