import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderEvent } from "../src/providers/types.js";
import { GUARD_WINDOW, classifyToollessReply, retryFailedReplies, retryNudge, type FailedReply } from "../src/tools/guard.js";

describe("classifyToollessReply", () => {
  it("flags announcements without a call, on new turns and after tool results", () => {
    for (const reply of [
      "I'll read BACKLOG.md and extract the backlog items in their existing order.",
      "The edit succeeded. I'll verify the file's exact contents with `cat`.",
      "Found it. Let me open the config next.",
      "Next, I will run the tests:",
      "Now I'm going to update the README.",
      "I need to check package.json first.",
      // Seen in the wild with OpenCode:
      "I'll pick up from the existing working tree rather than restart the panel redesign. I'll first check the interrupted changes and the agreed tab layout, then continue without overwriting unrelated work.\nI couldn't load the project-specific development skill, so I'll proceed by following the repository's own instructions and existing code conventions.\nFirst, I need the current Git state and the panel-related files.",
      "Vou consultar o CLAUDE.md do projeto para listar os itens do backlog registrados.",
      "My next step is to read the README.",
      "I should look at src/index.ts before editing.",
      "Preciso verificar o package.json primeiro.",
      "Agora vou rodar os testes:",
      "Deixa eu abrir o arquivo de configuração.",
      "Voy a leer el archivo BACKLOG.md.",
      "Déjame revisar el código primero.",
    ]) {
      assert.equal(classifyToollessReply(reply, true), "announced", reply);
      assert.equal(classifyToollessReply(reply, false), "announced", reply);
    }
  });

  it("flags refusals and faked completions only on new user turns", () => {
    const cases: Array<[string, FailedReply]> = [
      ["I couldn't access the file-writing tool, so `hello.txt` has not been created.", "refusal"],
      ["I’m unable to invoke the bridge’s file-writing tool through this chat interface.", "refusal"],
      ["Created `hello.txt` containing `hi`.", "faked"],
      ["(Done) Created `hello.txt` containing `hi`.", "faked"],
    ];
    for (const [reply, reason] of cases) {
      assert.equal(classifyToollessReply(reply, true), reason, reply);
      assert.equal(classifyToollessReply(reply, false), null, `after a tool result: ${reply}`);
    }
  });

  it("flags stalls blamed on the moment, even after tool results", () => {
    for (const reply of [
      "I found BACKLOG.md in the project root. I'll use that file as the source of truth, including its sections and unchecked items. I couldn't retrieve the file contents in this turn, so I don't want to invent or omit backlog items.",
      "I can't see the command output yet, so I won't guess.",
      "Não consegui ler o arquivo nesta resposta.",
    ]) {
      assert.equal(classifyToollessReply(reply, true), "refusal", reply);
      assert.equal(classifyToollessReply(reply, false), "refusal", reply);
    }
  });

  it("accepts real results after a tool call", () => {
    for (const reply of [
      "I couldn't find a BACKLOG.md file anywhere in this project.",
      "The tests could not run because `npm` is not installed.",
      "Não encontrei nenhum arquivo de backlog no projeto.",
    ]) {
      assert.equal(classifyToollessReply(reply, false), null, reply);
    }
  });

  it("leaves ordinary answers alone", () => {
    for (const reply of [
      "A ferryman carries people across a river.",
      "Sure! Which file should I edit?",
      "You can't divide by zero in JavaScript without getting Infinity.",
      "Happy to help. Let me know if you need anything else.",
      "I'll be honest: there's no backlog file here.",
      "",
      `I'll ${"really ".repeat(100)}read the file.`,
      "I need the file path to continue. Which file do you mean?",
      "Vou explicar: um barqueiro leva pessoas de uma margem à outra do rio.",
      "Posso ajudar com mais alguma coisa?",
    ]) {
      assert.equal(classifyToollessReply(reply, true), null, reply);
    }
  });

  it("builds a nudge that quotes the failed reply", () => {
    const nudge = retryNudge("announced", "I'll read BACKLOG.md.", "tool_call");
    assert.match(nudge, /"I'll read BACKLOG\.md\."/);
    assert.match(nudge, /only announced the next step/);
    assert.match(nudge, /`tool_call` block/);
  });
});

describe("retryFailedReplies", () => {
  const script = (...replies: ProviderEvent[][]) => {
    const seen: Array<{ reason: FailedReply; text: string } | null> = [];
    return {
      seen,
      attempt: async function* (previous: { reason: FailedReply; text: string } | null) {
        seen.push(previous);
        yield* replies[Math.min(seen.length - 1, replies.length - 1)]!;
      },
    };
  };
  const collect = async (gen: AsyncIterable<ProviderEvent>) => {
    const out: ProviderEvent[] = [];
    for await (const e of gen) out.push(e);
    return out;
  };
  const check = (text: string) => classifyToollessReply(text, false);
  const announce: ProviderEvent[] = [{ type: "text", text: "I'll read BACKLOG.md." }, { type: "finish", reason: "stop" }];
  const call: ProviderEvent[] = [
    { type: "tool_call", id: "c1", name: "read", arguments: '{"path":"BACKLOG.md"}' },
    { type: "finish", reason: "tool_calls" },
  ];

  it("retries with the failed reply and returns only the good attempt", async () => {
    const s = script(announce, call);
    const retries: string[] = [];
    const out = await collect(retryFailedReplies(s.attempt, { maxAttempts: 3, check, onRetry: (r, _t, n) => retries.push(`${r}:${n}`) }));
    assert.deepEqual(out, call);
    assert.deepEqual(s.seen, [null, { reason: "announced", text: "I'll read BACKLOG.md." }]);
    assert.deepEqual(retries, ["announced:2"]);
  });

  it("gives up after maxAttempts and returns the last reply", async () => {
    const s = script(announce);
    assert.deepEqual(await collect(retryFailedReplies(s.attempt, { maxAttempts: 3, check })), announce);
    assert.equal(s.seen.length, 3);
  });

  it("does not retry ordinary answers", async () => {
    const answer: ProviderEvent[] = [{ type: "text", text: "There are 3 items." }, { type: "finish", reason: "stop" }];
    const s = script(answer);
    assert.deepEqual(await collect(retryFailedReplies(s.attempt, { maxAttempts: 3, check })), answer);
    assert.equal(s.seen.length, 1);
  });

  it("streams reasoning right away, even from attempts that get retried", async () => {
    const thinking: ProviderEvent = { type: "reasoning", text: "Let me see." };
    const s = script([thinking, ...announce], call);
    const gen = retryFailedReplies(s.attempt, { maxAttempts: 3, check });
    assert.deepEqual((await gen.next()).value, thinking, "not held back like text");
    const rest = await collect(gen);
    assert.deepEqual(rest, call, "the announcement itself is still discarded");
  });

  it("streams long replies without waiting for the end", async () => {
    const long = "x".repeat(GUARD_WINDOW + 100);
    let finished = false;
    const attempt = async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text", text: long };
      finished = true;
      yield { type: "finish", reason: "stop" };
    };
    const first = await retryFailedReplies(attempt, { maxAttempts: 3, check }).next();
    assert.deepEqual(first.value, { type: "text", text: long });
    assert.equal(finished, false);
  });
});
