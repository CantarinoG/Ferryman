import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * An error a provider wants reported to the client with a specific
 * OpenAI-style status/type/code, instead of a generic 502.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: ContentfulStatusCode = 502,
    readonly type = "provider_error",
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * The prompt doesn't fit. Shaped like OpenAI's own error so clients that
 * handle context overflow (e.g. by compacting the conversation) recognize it.
 */
export const contextLengthExceeded = (detail: string) =>
  new ProviderError(
    `This model's maximum context length was exceeded: ${detail} Please reduce the length of the messages.`,
    400,
    "invalid_request_error",
    "context_length_exceeded",
  );
