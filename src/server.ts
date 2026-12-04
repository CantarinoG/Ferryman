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
  type ToolCall,
  type Usage,
} from "./openai/types.js";
import { ProviderError } from "./providers/errors.js";
import type { ProviderRegistry } from "./providers/registry.js";
import type { ProviderEvent } from "./providers/types.js";
import { parseToolChoice } from "./tools/protocol.js";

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

/** OpenAI-shaped error for a provider failure. */
function providerFailure(providerId: string, err: unknown): { status: ContentfulStatusCode; body: ErrorBody } {
  if (err instanceof ProviderError) {
    return { status: err.status, body: { error: { message: err.message, type: err.type, param: null, code: err.code } } };
  }
  const message = `Provider '${providerId}' failed: ${(err as Error).message}`;
  return { status: 502, body: { error: { message, type: "provider_error", param: null, code: null } } };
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
    // The client may already be gone: "abort" won't fire again for that.
    if (c.req.raw.signal.aborted) abort.abort();
    const events = provider
      .chat({
        model: req.model,
        messages: req.messages,
        ...(req.tools ? { tools: req.tools } : {}),
        toolChoice: parseToolChoice(req.tool_choice),
        ...(typeof req.reasoning_effort === "string" ? { reasoningEffort: req.reasoning_effort } : {}),
        signal: abort.signal,
      })
      [Symbol.asyncIterator]();

    // Wait for the provider's first event before responding, so failures that
    // happen before any output (e.g. prompt too long) get a real HTTP status.
    let first: IteratorResult<ProviderEvent>;
    try {
      first = await events.next();
    } catch (err) {
      const { status, body } = providerFailure(provider.id, err);
      return c.json(body, status);
    }
    // Stops the provider (running its cleanup, e.g. freeing the site for the
    // next request). Not awaited: it can't finish while the provider is busy.
    const stop = () => void events.return?.(undefined)?.catch(() => {});
    const providerId = provider.id;
    // The client left before any output: nobody to answer. (Writing to its
    // closed stream would wait forever and keep the provider busy.)
    if (abort.signal.aborted) {
      stop();
      return c.body(null, 499 as never);
    }
    async function* rest(): AsyncGenerator<ProviderEvent> {
      if (first.done) return;
      yield first.value;
      for (let r = await events.next(); !r.done; r = await events.next()) yield r.value;
    }

    const toToolCall = (e: Extract<ProviderEvent, { type: "tool_call" }>): ToolCall => ({
      id: e.id,
      type: "function",
      function: { name: e.name, arguments: e.arguments },
    });

    if (!req.stream) {
      let content = "";
      let reasoning = "";
      const toolCalls: ToolCall[] = [];
      let finish: FinishReason = "stop";
      try {
        for await (const event of rest()) {
          if (event.type === "text") content += event.text;
          else if (event.type === "reasoning") reasoning += event.text;
          else if (event.type === "tool_call") toolCalls.push(toToolCall(event));
          else finish = event.reason;
        }
      } catch (err) {
        const { status, body } = providerFailure(provider.id, err);
        return c.json(body, status);
      }
      const completion: ChatCompletion = {
        id,
        object: "chat.completion",
        created,
        model: req.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: toolCalls.length > 0 && !content ? null : content,
              ...(reasoning ? { reasoning_content: reasoning } : {}),
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls.length > 0 ? "tool_calls" : finish,
          },
        ],
        usage: usageFor(content + toolCalls.map((t) => t.function.name + t.function.arguments).join("")),
      };
      return c.json(completion);
    }

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        abort.abort();
        stop();
      });
      try {
        await streamReply(stream);
      } finally {
        stop();
      }
    });

    async function streamReply(stream: Parameters<Parameters<typeof streamSSE>[1]>[0]): Promise<void> {
      const chunk = (delta: ChatCompletionChunk["choices"][number]["delta"], finish: FinishReason | null = null): ChatCompletionChunk => ({
        id,
        object: "chat.completion.chunk",
        created,
        model: req.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) });

      let content = "";
      let toolIndex = 0;
      let finish: FinishReason = "stop";
      try {
        await send(chunk({ role: "assistant", content: "" }));
        for await (const event of rest()) {
          if (abort.signal.aborted) return;
          if (event.type === "reasoning") {
            await send(chunk({ reasoning_content: event.text }));
          } else if (event.type === "text") {
            content += event.text;
            await send(chunk({ content: event.text }));
          } else if (event.type === "tool_call") {
            content += event.name + event.arguments;
            await send(chunk({ tool_calls: [{ index: toolIndex++, ...toToolCall(event) }] }));
          } else {
            finish = event.reason;
          }
        }
        await send(chunk({}, toolIndex > 0 ? "tool_calls" : finish));
        if (req.stream_options?.include_usage) {
          await send({ ...chunk({}), choices: [], usage: usageFor(content) });
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        await send(providerFailure(providerId, err).body);
      }
      if (abort.signal.aborted) return;
      await stream.writeSSE({ data: "[DONE]" });
    }
  });

  app.notFound((c) => openAIError(c, 404, `Unknown route ${c.req.method} ${c.req.path}`, "invalid_request_error"));
  app.onError((err, c) => openAIError(c, 500, err.message, "server_error"));

  return app;
}
