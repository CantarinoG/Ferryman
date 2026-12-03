import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  messageText,
  type ChatCompletion,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ErrorBody,
  type FinishReason,
  type Usage,
} from "./openai/types.js";
import type { ProviderRegistry } from "./providers/registry.js";

function openAIError(
  c: Context,
  status: ContentfulStatusCode,
  message: string,
  type: string,
  code: string | null = null,
  param: string | null = null,
) {
  const body: ErrorBody = { error: { message, type, param, code } };
  return c.json(body, status);
}

/** Rough token estimate (~4 chars/token); web UIs don't report real usage. */
const estimateTokens = (text: string) => Math.ceil(text.length / 4);

function validate(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return "Request body must be a JSON object.";
  const b = body as Partial<ChatCompletionRequest>;
  if (typeof b.model !== "string" || !b.model) return "'model' is required.";
  if (!Array.isArray(b.messages) || b.messages.length === 0) return "'messages' must be a non-empty array.";
  return null;
}

export function createApp(registry: ProviderRegistry): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/v1/models", (c) =>
    c.json({
      object: "list",
      data: registry.models().map((m) => ({ id: m.id, object: "model", created: 0, owned_by: m.ownedBy })),
    }),
  );

  app.post("/v1/chat/completions", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return openAIError(c, 400, "Request body is not valid JSON.", "invalid_request_error");
    }
    const problem = validate(body);
    if (problem) return openAIError(c, 400, problem, "invalid_request_error");
    const req = body as ChatCompletionRequest;

    const provider = registry.resolve(req.model);
    if (!provider) {
      return openAIError(c, 404, `The model '${req.model}' does not exist.`, "invalid_request_error", "model_not_found", "model");
    }

    const id = `chatcmpl-${randomUUID().replaceAll("-", "")}`;
    const created = Math.floor(Date.now() / 1000);
    const promptTokens = estimateTokens(req.messages.map(messageText).join("\n"));
    const usageFor = (completion: string): Usage => {
      const completionTokens = estimateTokens(completion);
      return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    };

    const abort = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => abort.abort(), { once: true });
    const events = provider.chat({
      model: req.model,
      messages: req.messages,
      ...(req.tools ? { tools: req.tools } : {}),
      signal: abort.signal,
    });

    if (!req.stream) {
      let content = "";
      let finish: FinishReason = "stop";
      try {
        for await (const event of events) {
          if (event.type === "text") content += event.text;
          else finish = event.reason;
        }
      } catch (err) {
        return openAIError(c, 502, `Provider '${provider.id}' failed: ${(err as Error).message}`, "provider_error");
      }
      const completion: ChatCompletion = {
        id,
        object: "chat.completion",
        created,
        model: req.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
        usage: usageFor(content),
      };
      return c.json(completion);
    }

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => abort.abort());
      const chunk = (delta: ChatCompletionChunk["choices"][number]["delta"], finish: FinishReason | null = null): ChatCompletionChunk => ({
        id,
        object: "chat.completion.chunk",
        created,
        model: req.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) });

      let content = "";
      let finish: FinishReason = "stop";
      try {
        await send(chunk({ role: "assistant", content: "" }));
        for await (const event of events) {
          if (abort.signal.aborted) return;
          if (event.type === "text") {
            content += event.text;
            await send(chunk({ content: event.text }));
          } else {
            finish = event.reason;
          }
        }
        await send(chunk({}, finish));
        if (req.stream_options?.include_usage) {
          await send({ ...chunk({}), choices: [], usage: usageFor(content) });
        }
      } catch (err) {
        const error: ErrorBody = {
          error: { message: `Provider '${provider.id}' failed: ${(err as Error).message}`, type: "provider_error" },
        };
        await send(error);
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  });

  app.notFound((c) => openAIError(c, 404, `Unknown route ${c.req.method} ${c.req.path}`, "invalid_request_error"));
  app.onError((err, c) => openAIError(c, 500, err.message, "server_error"));

  return app;
}
