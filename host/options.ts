// The command line of `tg run opentrack`.
import { parseArgs } from "node:util";

export interface Target { host: string; port: number }

export const DEFAULT_TARGET: Target = { host: "127.0.0.1", port: 4242 };

export const USAGE = `tg run opentrack: the goggles' head tracking as OpenTrack's "UDP over network" input, over USB

  tg run opentrack [--udp=HOST[:PORT]] [--print [--hz=N]]

  --udp=HOST[:PORT]  where OpenTrack listens (default ${DEFAULT_TARGET.host}:${DEFAULT_TARGET.port})
  --print            also print the pose on stdout, as: yaw=1.00 pitch=-2.00 roll=0.50
  --hz=N             lines per second of --print, 1 to 100 (default 10)

r recenters; q or Ctrl-C ends it.
`;

export type Job =
  | { do: "help" }
  | { do: "relay"; target: Target; print: boolean; hz: number };

export function parseTarget(s: string): Target {
  const m = /^(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/.exec(s);
  const port = m?.[2] === undefined ? DEFAULT_TARGET.port : Number(m[2]);
  if (!m || port < 1 || port > 65535) throw new Error(`--udp must be HOST or HOST:PORT (port 1..65535), not "${s}"`);
  return { host: m[1].replace(/^\[|\]$/g, ""), port };
}

export function parseOptions(argv: string[]): Job {
  const { values: v } = parseArgs({
    args: argv,
    options: { help: { type: "boolean", short: "h" }, udp: { type: "string" }, print: { type: "boolean" }, hz: { type: "string" } },
  });
  if (v.help) return { do: "help" };
  const hz = v.hz === undefined ? 10 : Number(v.hz);
  if (!Number.isInteger(hz) || hz < 1 || hz > 100) throw new Error("--hz must be 1 to 100");
  if (v.hz !== undefined && !v.print) throw new Error("--hz goes with --print");
  return { do: "relay", target: v.udp === undefined ? DEFAULT_TARGET : parseTarget(v.udp), print: !!v.print, hz };
}
