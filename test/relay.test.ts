import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pipe } from "#tg/core/link.ts";
import { DEFAULT_TARGET, parseOptions, parseTarget } from "../host/options.ts";
import { decode, PACKET, Packets, relay } from "../host/relay.ts";

const packet = (yaw: number) => {
  const b = Buffer.alloc(PACKET);
  b.writeDoubleLE(yaw, 24);
  b.writeDoubleLE(-1, 32);
  b.writeDoubleLE(2.5, 40);
  return new Uint8Array(b);
};

test("packets are cut out of chunks wherever the stream broke", () => {
  const all = Buffer.concat([packet(1), packet(2), packet(3)]);
  const p = new Packets();
  const got: number[] = [];
  let at = 0;
  for (const to of [5, PACKET + 1, 2 * PACKET + 7, all.length]) {
    for (const x of p.push(new Uint8Array(all.subarray(at, to)))) got.push(decode(x)[3]);
    at = to;
  }
  assert.deepEqual(got, [1, 2, 3]);
});

test("a packet is x, y, z, yaw, pitch, roll as little-endian doubles", () => {
  assert.deepEqual(decode(packet(10)), [0, 0, 0, 10, -1, 2.5]);
});

test("relay hands over every packet and says why the stream ended", async () => {
  const chunks = [packet(1).subarray(0, 20), Uint8Array.of(...packet(1).subarray(20), ...packet(2))];
  const pipe: Pipe = {
    async send() {}, async close() {},
    async recv() { const c = chunks.shift(); if (!c) throw new Error("the stream ended: the mod closed the stream"); return c; },
  };
  const got: number[] = [];
  const why = await relay(pipe, (p) => got.push(decode(p)[3]));
  assert.deepEqual(got, [1, 2]);
  assert.match(why, /the mod closed the stream/);
});

test("--udp takes a host with an optional port", () => {
  assert.deepEqual(parseTarget("10.0.0.2"), { host: "10.0.0.2", port: 4242 });
  assert.deepEqual(parseTarget("pc.local:5000"), { host: "pc.local", port: 5000 });
  assert.deepEqual(parseTarget("[::1]:5000"), { host: "::1", port: 5000 });
  for (const bad of ["", "h:0", "h:70000", "h:x"]) assert.throws(() => parseTarget(bad), /--udp must be/, bad);
});

test("the defaults send to OpenTrack on this computer", () => {
  assert.deepEqual(parseOptions([]), { do: "relay", target: DEFAULT_TARGET, print: false, hz: 10 });
  assert.deepEqual(parseOptions(["--print", "--udp=h:1"]), { do: "relay", target: { host: "h", port: 1 }, print: true, hz: 10 });
  assert.equal((parseOptions(["--print", "--hz=30"]) as { hz: number }).hz, 30);
  for (const bad of [["--hz=30"], ["--print", "--hz=0"], ["--print", "--hz=x"]]) assert.throws(() => parseOptions(bad), /--hz/);
  assert.equal(parseOptions(["-h"]).do, "help");
  assert.throws(() => parseOptions(["--nope"]), /Unknown option/);
});
