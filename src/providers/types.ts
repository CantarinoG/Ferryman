import type { ChatMessage, FinishReason, ToolDefinition } from "../openai/types.js";

export interface ModelInfo {
  /** Model id as exposed to clients, e.g. "echo" or "chatgpt/gpt-5". */
  id: string;
  ownedBy: string;
}

export interface ProviderRequest {
  /** Model id as requested by the client (one of the provider's ModelInfo ids). */
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  /** Fires when the client disconnects; providers should stop work promptly. */
  signal: AbortSignal;
}

/** Events a provider emits while producing a reply. */
export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "finish"; reason: FinishReason };

/**
 * A backend that can answer chat requests (a web chat UI, a dummy echo, ...).
 * Providers stream their output as an async iterable of events; the HTTP layer
 * turns that into either an SSE stream or a single JSON response.
 */
export interface Provider {
  readonly id: string;
  models(): ModelInfo[];
  chat(request: ProviderRequest): AsyncIterable<ProviderEvent>;
  /** Optional cleanup (close browsers, etc). */
  close?(): Promise<void>;
}
