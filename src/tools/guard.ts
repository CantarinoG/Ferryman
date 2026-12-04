import type { ProviderEvent } from "../providers/types.js";

/** Replies longer than this are treated as real answers and streamed right away. */
export const GUARD_WINDOW = 600;

// Patterns cover English, Portuguese and Spanish, the languages seen so far.
// JS's \b is ASCII-only, so words ending in accented letters avoid it.
const REFUSAL =
  /\b(?:can['’]?t|cannot|can not|unable to|not able to|couldn['’]?t|could not|don['’]?t have (?:access|the ability)|no access)\b|\bn[ãa]o (?:consegui|consigo|posso|pude|tenho acesso)|\bno (?:pude|puedo|tengo acceso)/i;
const TOOLISH =
  /\b(?:tools?|files?|access|execute|run|bridge|command|create|write|read|edit|interface|environment|system|contents?|output|arquivos?|ler|comando|ferramentas?|sa[ií]da|archivos?|leer)\b/i;
const FAKED = /^\W*(?:\(done\)\s*)?(?:i['’]?ve |i have )?(?:created|wrote|written|updated|saved|edited|deleted|removed|ran|executed|added|modified|renamed|moved|installed|done)\b/i;
/** Blaming the moment ("in this turn", "yet") marks a stall rather than a real result. */
const MOMENT =
  /\b(?:in|during|on) this (?:turn|response|reply|message|step)\b|\b(?:yet|right now|at the moment|at this point|for now)\b|\bnest[ae] (?:resposta|mensagem|etapa|turno|momento)|\bpor (?:enquanto|ahora)|\bainda n[ãa]o|\btodav[ií]a/i;

const LEAD = String.raw`(?:(?:now|next|first|then|so|ok(?:ay)?|agora|primeiro|em seguida|ent[ãa]o|ahora|primero|luego|entonces),?\s+)?`;
const SUBJECT = [
  String.raw`i['’]?ll(?: need to)?|i will|i['’]?m (?:now )?going to|i am going to|let me|let['’]?s|i need(?: to)?|i should|i must|i want to|i['’]?d like to|(?:my|the) next step is(?: to)?`,
  String.raw`vou|irei|vamos|preciso(?: de)?|deix[ae](?:-me| eu)|devo`,
  String.raw`voy a|vamos a|d[ée]jame|necesito|tengo que`,
].join("|");
/** A final sentence stating what the model is about to do ("I'll read X."). */
const ANNOUNCED = new RegExp(
  String.raw`(?:^|[.!?:]\s+|\n\s*)${LEAD}(${SUBJECT})\s+(?!know\b)((?:[^.!?:\n]|[.!?:](?=\S))*)[.:…]?\s*$`,
  "i",
);
// Punctuation only ends a sentence when followed by whitespace, so file names
// like BACKLOG.md don't cut the sentence short.

/** "I need more details from you." asks the user for something; not a stall. */
const ASKS_USER = /\b(?:you|your|voc[êe]|seu|sua|usted|tu)\b/i;

export type FailedReply = "refusal" | "faked" | "announced";

/**
 * Classifies a short reply that called no tool. `newTurn` is true when the
 * model was answering a fresh user message; after a tool result, statements
 * like "Created hello.txt" or "I couldn't find the file" are legitimate, so
 * only announcements and stalls ("I couldn't read it in this turn") count there.
 */
export function classifyToollessReply(text: string, newTurn: boolean): FailedReply | null {
  const reply = text.trim();
  if (!reply || reply.length > GUARD_WINDOW) return null;
  const announced = ANNOUNCED.exec(reply);
  if (announced && !(/^(?:i need|preciso|necesito)/i.test(announced[1]!) && ASKS_USER.test(announced[2]!))) return "announced";
  if (REFUSAL.test(reply) && TOOLISH.test(reply) && MOMENT.test(reply)) return "refusal";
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
      // Thinking isn't checked, so it streams right away instead of being held.
      if (event.type === "reasoning") {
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
