import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, DEFAULTS, parseConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("uses defaults", () => {
    assert.deepEqual(parseConfig([], {}), { kind: "run", config: DEFAULTS });
  });

  it("reads environment variables", () => {
    assert.deepEqual(parseConfig([], { FERRYMAN_HOST: "0.0.0.0", FERRYMAN_PORT: "9000" }), {
      kind: "run",
      config: { host: "0.0.0.0", port: 9000, headless: true },
    });
  });

  it("lets flags override environment", () => {
    assert.deepEqual(parseConfig(["-H", "::1", "--port", "1234"], { FERRYMAN_HOST: "0.0.0.0", FERRYMAN_PORT: "9000" }), {
      kind: "run",
      config: { host: "::1", port: 1234, headless: true },
    });
  });

  it("enables headed mode from flag or environment", () => {
    const headless = (argv: string[], env: NodeJS.ProcessEnv) => {
      const parsed = parseConfig(argv, env);
      assert.equal(parsed.kind, "run");
      return parsed.kind === "run" && parsed.config.headless;
    };
    assert.equal(headless(["--headed"], {}), false);
    assert.equal(headless([], { FERRYMAN_HEADED: "1" }), false);
    assert.equal(headless([], { FERRYMAN_HEADED: "false" }), true);
    assert.equal(headless(["--headed"], { FERRYMAN_HEADED: "0" }), false);
    assert.throws(() => parseConfig([], { FERRYMAN_HEADED: "maybe" }), ConfigError);
  });

  it("handles --help and --version", () => {
    assert.deepEqual(parseConfig(["--help"], {}), { kind: "help" });
    assert.deepEqual(parseConfig(["-v"], {}), { kind: "version" });
  });

  it("rejects bad ports and unknown flags", () => {
    assert.throws(() => parseConfig(["--port", "99999"], {}), ConfigError);
    assert.throws(() => parseConfig([], { FERRYMAN_PORT: "abc" }), ConfigError);
    assert.throws(() => parseConfig(["--bogus"], {}), ConfigError);
  });
});
