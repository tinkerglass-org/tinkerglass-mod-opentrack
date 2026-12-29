// The command line of `tg run opentrack`.
import { parseArgs } from "node:util";

export interface Target { host: string; port: number }

export const DEFAULT_TARGET: Target = { host: "127.0.0.1", port: 4242 };

export const USAGE = `tg run opentrack: the goggles' head tracking as OpenTrack's "UDP over network" input, over USB

  tg run opentrack [--udp=HOST[:PORT]] [--print]

  --udp=HOST[:PORT]  where OpenTrack listens (default ${DEFAULT_TARGET.host}:${DEFAULT_TARGET.port})
  --print            also print the pose, ten times a second, on stdout

r recenters; q or Ctrl-C ends it.
`;

export type Job =
  | { do: "help" }
  | { do: "relay"; target: Target; print: boolean };

export function parseTarget(s: string): Target {
  const m = /^(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/.exec(s);
  const port = m?.[2] === undefined ? DEFAULT_TARGET.port : Number(m[2]);
  if (!m || port < 1 || port > 65535) throw new Error(`--udp must be HOST or HOST:PORT (port 1..65535), not "${s}"`);
  return { host: m[1].replace(/^\[|\]$/g, ""), port };
}

export function parseOptions(argv: string[]): Job {
  const { values: v } = parseArgs({
    args: argv,
    options: { help: { type: "boolean", short: "h" }, udp: { type: "string" }, print: { type: "boolean" } },
  });
  if (v.help) return { do: "help" };
  return { do: "relay", target: v.udp === undefined ? DEFAULT_TARGET : parseTarget(v.udp), print: !!v.print };
}
