import type { ModelInfo, Provider } from "./types.js";

/** Maps model ids to the provider that serves them. */
export class ProviderRegistry {
  readonly #providers: Provider[] = [];

  register(provider: Provider): this {
    this.#providers.push(provider);
    return this;
  }

  models(): ModelInfo[] {
    return this.#providers.flatMap((p) => p.models());
  }

  resolve(model: string): Provider | undefined {
    return this.#providers.find((p) => p.models().some((m) => m.id === model));
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.#providers.map((p) => p.close?.()));
  }
}
