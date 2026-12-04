/** FERRYMAN_DEBUG=1 logs each step of a request with a timestamp, to stderr. */
export const DEBUG = /^(1|true|yes|on)$/i.test(process.env.FERRYMAN_DEBUG ?? "");

export function debug(scope: string, message: string): void {
  if (DEBUG) console.error(`${new Date().toISOString().slice(11, 23)} [${scope}] ${message}`);
}
