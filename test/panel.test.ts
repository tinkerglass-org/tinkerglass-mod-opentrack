import assert from "node:assert/strict";
import { test } from "node:test";
import { addressError, forEachLine, parsePoseLine, portError, relayArgs, relayHostError } from "../web/settings.ts";
import { PACKET, poseOf } from "../web/wire.ts";

test("the goggles' address is an IPv4 address or empty, the port 1 to 65535", () => {
  for (const ok of ["", "192.168.4.2", "10.0.0.255"]) assert.equal(addressError(ok), null, ok);
  for (const bad of ["pc.local", "1.2.3", "1.2.3.256", "1.2.3.4:5", " 1.2.3.4"]) assert.ok(addressError(bad), bad);
  for (const ok of ["1", "4242", "65535"]) assert.equal(portError(ok), null, ok);
  for (const bad of ["", "0", "65536", "x", "-1", "42.5"]) assert.ok(portError(bad), bad);
});

test("the relay's host is a name or an address, and its arguments survive the panel's launch rules", () => {
  for (const ok of ["127.0.0.1", "pc.local", "[::1]"]) assert.equal(relayHostError(ok), null, ok);
  for (const bad of ["", "a b", "x;y", "[", "a/b"]) assert.ok(relayHostError(bad), bad);
  assert.deepEqual(relayArgs("127.0.0.1", "4242"), ["--udp=127.0.0.1:4242", "--print", "--hz=30"]);
});

test("--print lines come back as poses", () => {
  assert.deepEqual(parsePoseLine("yaw=1.50 pitch=-2.00 roll=0.25\n"), { yaw: 1.5, pitch: -2, roll: 0.25 });
  for (const bad of ["", "head tracking ended", "yaw=x pitch=1 roll=2"]) assert.equal(parsePoseLine(bad), null, bad);
  const b = Buffer.alloc(PACKET);
  b.writeDoubleLE(3, 24); b.writeDoubleLE(4, 32); b.writeDoubleLE(5, 40);
  assert.deepEqual(poseOf(new Uint8Array(b)), { yaw: 3, pitch: 4, roll: 5 });
});

test("lines are cut out of chunks wherever the output broke", async () => {
  const enc = new TextEncoder();
  const chunks = ["yaw=1 pi", "tch=2 roll=3\nyaw=4", " pitch=5 roll=6\nlast"];
  const stream = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
  const got: string[] = [];
  await forEachLine(stream, (l) => got.push(l));
  assert.deepEqual(got, ["yaw=1 pitch=2 roll=3", "yaw=4 pitch=5 roll=6", "last"]);
});
