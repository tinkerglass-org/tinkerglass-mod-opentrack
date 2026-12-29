// What the panel accepts in its fields, and what `tg run opentrack --print` says.
import type { Pose } from "./wire.ts";

export const DEFAULT_PORT = "4242";
export const DEFAULT_RELAY_HOST = "127.0.0.1";

export function portError(v: string): string | null {
  return /^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535 ? null : "a port from 1 to 65535";
}

/** The goggles' `host` setting: an IPv4 address, or empty for none. */
export function addressError(v: string): string | null {
  if (v === "") return null;
  const parts = v.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && +p <= 255) ? null : "an IPv4 address such as 192.168.4.2";
}

/** Where the PC's program sends the datagrams: a name or an address. */
export function relayHostError(v: string): string | null {
  return /^[A-Za-z0-9._-]{1,63}$/.test(v) || /^\[[0-9A-Fa-f:.]+\]$/.test(v) ? null : "a host name or an address";
}

export const relayArgs = (host: string, port: string, hz = 30): string[] => [`--udp=${host}:${port}`, "--print", `--hz=${hz}`];

/** A line of `--print`: yaw=1.00 pitch=-2.00 roll=0.50 */
export function parsePoseLine(line: string): Pose | null {
  const m = /^yaw=(-?[\d.]+) pitch=(-?[\d.]+) roll=(-?[\d.]+)$/.exec(line.trim());
  return m ? { yaw: +m[1], pitch: +m[2], roll: +m[3] } : null;
}

/** Calls `fn` for each line of a program's output; resolves when the output ends. */
export async function forEachLine(stream: ReadableStream<Uint8Array>, fn: (line: string) => void): Promise<void> {
  const reader = stream.getReader(), text = new TextDecoder();
  let rest = "";
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    rest += text.decode(r.value, { stream: true });
    for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) { fn(rest.slice(0, nl)); rest = rest.slice(nl + 1); }
  }
  if (rest) fn(rest);
}
