// What the goggles' program sends on its link stream: OpenTrack datagrams of PACKET bytes back to
// back, cut at any byte. The panel and `tg run opentrack` read it the same way. A host sends
// RECENTER or QUIT to the goggles.
import contract from "../contract.json" with { type: "json" };

export const PACKET: number = contract.opentrack.packet_bytes;
export const RECENTER = Uint8Array.of(contract.opentrack.recenter_byte);
export const QUIT = Uint8Array.of(contract.opentrack.quit_byte);

export interface Pose { yaw: number; pitch: number; roll: number }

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

export const poseOf = (packet: Uint8Array): Pose => {
  const [, , , yaw, pitch, roll] = decode(packet);
  return { yaw, pitch, roll };
};
