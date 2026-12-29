// Hands the packets of the link stream on, for `tg run opentrack` (the packet format is web/wire.ts).
import type { Pipe } from "#tg/core/link.ts";
import { Packets } from "../web/wire.ts";

export { decode, PACKET, Packets, QUIT, RECENTER } from "../web/wire.ts";

/** Hands every packet of the stream to `emit` until it ends; resolves with why it did. */
export async function relay(stream: Pipe, emit: (packet: Uint8Array) => void): Promise<string> {
  const packets = new Packets();
  try {
    for (;;) for (const p of packets.push(await stream.recv())) emit(p);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
