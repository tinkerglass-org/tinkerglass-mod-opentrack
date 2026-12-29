// What arrives on the link stream: OpenTrack datagrams of PACKET bytes back to back, cut at any
// byte. The host sends RECENTER to the goggles.
import contract from "../contract.json" with { type: "json" };
import type { Pipe } from "#tg/core/link.ts";

export const PACKET: number = contract.opentrack.packet_bytes;
export const RECENTER = Uint8Array.of(contract.opentrack.recenter_byte);

/** Whole packets out of arbitrary chunks. */
export class Packets {
  private rest = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    let b = chunk;
    if (this.rest.length) {
      b = new Uint8Array(this.rest.length + chunk.length);
      b.set(this.rest);
      b.set(chunk, this.rest.length);
    }
    const out: Uint8Array[] = [];
    let at = 0;
    for (; at + PACKET <= b.length; at += PACKET) out.push(b.subarray(at, at + PACKET));
    this.rest = b.slice(at);
    return out;
  }
}

/** x, y, z, yaw, pitch, roll as the packet carries them. */
export function decode(packet: Uint8Array): number[] {
  const v = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  return Array.from({ length: 6 }, (_, i) => v.getFloat64(i * 8, true));
}

/** Hands every packet of the stream to `emit` until it ends; resolves with why it did. */
export async function relay(stream: Pipe, emit: (packet: Uint8Array) => void): Promise<string> {
  const packets = new Packets();
  try {
    for (;;) for (const p of packets.push(await stream.recv())) emit(p);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
