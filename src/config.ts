import { parseArgs } from "node:util";

export interface Config {
  host: string;
  port: number;
}

export const DEFAULTS: Config = { host: "127.0.0.1", port: 8642 };

export const HELP = `Usage: ferryman [options]

Bridge LLM web chat UIs to an OpenAI-compatible API.

Options:
  -H, --host <host>   Interface to listen on   (env FERRYMAN_HOST, default ${DEFAULTS.host})
  -p, --port <port>   Port to listen on        (env FERRYMAN_PORT, default ${DEFAULTS.port})
  -v, --version       Print version and exit
  -h, --help          Show this help and exit
`;

export class ConfigError extends Error {}

function parsePort(value: string, source: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`Invalid port '${value}' from ${source}; expected an integer 0-65535.`);
  }
  return port;
}

export type ParsedArgs =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "run"; config: Config };

/** Resolve config with precedence: CLI flags > environment > defaults. */
export function parseConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        host: { type: "string", short: "H" },
        port: { type: "string", short: "p" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }

  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };

  const host = values.host ?? env.FERRYMAN_HOST ?? DEFAULTS.host;
  const port =
    values.port !== undefined
      ? parsePort(values.port, "--port")
      : env.FERRYMAN_PORT
        ? parsePort(env.FERRYMAN_PORT, "FERRYMAN_PORT")
        : DEFAULTS.port;

  return { kind: "run", config: { host, port } };
}
