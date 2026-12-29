// The program against the host hub (fake MCU, see device/core/hub/mcu_fake.c): UDP from the
// goggles, the link stream (connected to directly: core.link only relays it) and the switch.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostHub } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { gen, genMod } from "../../../host/cli/src/gen.ts";
import { killAll, tmpDir } from "../../../host/leftovers.ts";
import { linuxC } from "../../../host/testing.ts";
import { decode, PACKET, Packets, QUIT, RECENTER } from "../host/relay.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MOD = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = tmpDir("ot-bin-");
const HUB = join(BIN, "tinkerglass_hub");
const OPENTRACK = join(BIN, "opentrack");
const procs: ChildProcess[] = [];

before(() => {
  buildHostHub(REPO, HUB);
  gen(REPO, false);
  genMod(MOD, "opentrack", false);
  execFileSync("cc", ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O1", "-g", "-I", join(REPO, "device/sdk"), "-I", join(MOD, "gen"),
    "-o", OPENTRACK, join(MOD, "src/opentrack.c"), "-lm"], { stdio: "inherit" });
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 6000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

function makeRoot(conf = "") {
  const dir = tmpDir("ot-");
  const run = join(dir, "data/tinkerglass/run");
  for (const d of ["hub", "opentrack"]) mkdirSync(join(run, d), { recursive: true });
  writeFileSync(join(dir, "opentrack.conf"), conf);
  const env = { ...process.env, TG_ROOT: dir, TG_RUN_ROOT: run, TG_RUN_DIR: join(run, "opentrack"), TG_CONFIG_FILE: join(dir, "opentrack.conf") };
  return { dir, run, env, conf: join(dir, "opentrack.conf") };
}
type Root = ReturnType<typeof makeRoot>;
const mcu = (r: Root) => (existsSync(join(r.dir, "mcu")) ? readFileSync(join(r.dir, "mcu"), "utf8").trim() : "");
const log = (r: Root) => (existsSync(join(r.run, "opentrack/opentrack.log")) ? readFileSync(join(r.run, "opentrack/opentrack.log"), "utf8") : "");

async function startHub(r: Root) {
  const hub = spawn(HUB, [], { env: r.env, stdio: "ignore" });
  procs.push(hub);
  await until(() => existsSync(join(r.run, "hub/hub.sock")), 4000, "hub");
  return hub;
}

function start(r: Root, by?: string) {
  const env = { ...r.env, ...(by ? { TG_LAUNCHED_BY: by } : {}) };
  const p = spawn(OPENTRACK, [], { env, stdio: "ignore" });
  procs.push(p);
  const exited = new Promise<number | null>((ok) => p.once("exit", (code) => ok(code)));
  return { p, exited };
}

async function udpPort() {
  const s = createSocket("udp4");
  await new Promise<void>((ok) => s.bind(0, "127.0.0.1", ok));
  return s;
}

async function streamClient(r: Root) {
  const sock = join(r.run, "opentrack/stream.sock");
  await until(() => existsSync(sock), 4000, "stream.sock");
  const c: Socket = connect(sock);
  const packets = new Packets();
  const yaw: number[] = [];
  c.on("data", (d: Buffer) => { for (const p of packets.push(new Uint8Array(d))) yaw.push(decode(p)[3]); });
  await new Promise<void>((ok, fail) => c.once("connect", ok).once("error", fail));
  return { c, yaw };
}

test("a PC address in the settings: UDP datagrams of six doubles while the switch is on, the IMU off after", { timeout: 60_000 }, async () => {
  const udp = await udpPort();
  const r = makeRoot(`host=127.0.0.1\nport=${udp.address().port}\n`);
  await startHub(r);
  const got: number[][] = [];
  udp.on("message", (m) => { assert.equal(m.length, PACKET); got.push(decode(new Uint8Array(m))); });
  const { exited } = start(r, "menu");
  await until(() => got.length >= 100, 6000, "datagrams");
  assert.equal(mcu(r), "on");
  assert.ok(Math.abs(got[0][3]) < 1, "the first sample is straight ahead");
  assert.ok(Math.abs(got[99][3]) > 5, "the head turns in the fake MCU");
  assert.deepEqual(got[0].slice(0, 3), [0, 0, 0]);
  assert.match(readFileSync(join(r.run, "opentrack/status"), "utf8"), /value=Tracking/);
  // a tap on the running switch stops it
  const tap = start(r, "menu");
  assert.equal(await tap.exited, 0);
  assert.equal(await exited, 0);
  await until(() => mcu(r) === "off", 3000, "MCU off");
  assert.ok(!existsSync(join(r.run, "opentrack/opentrack.pid")));
  udp.close();
});

test("the link stream: packets, recenter by byte and by signal, and the end with the last client", { timeout: 60_000 }, async () => {
  const r = makeRoot();
  await startHub(r);
  const { exited } = start(r);
  const { c, yaw } = await streamClient(r);
  await until(() => yaw.length >= 100, 6000, "packets");
  assert.equal(mcu(r), "on");
  assert.ok(Math.abs(yaw[99]) > 5);
  const n = yaw.length;
  c.write(RECENTER);
  await until(() => yaw.slice(n).some((y) => Math.abs(y) < 1), 3000, "yaw near 0 after the recenter byte");
  await until(() => yaw.at(-1)! > 3, 3000, "turning again");
  const before = yaw.length;
  execFileSync(OPENTRACK, ["recenter"], { env: r.env });
  await until(() => yaw.slice(before).some((y) => Math.abs(y) < 1), 3000, "yaw near 0 after recenter");
  c.destroy();
  assert.equal(await exited, 0);
  await until(() => mcu(r) === "off", 3000, "MCU off after the last client left");
  assert.match(log(r), /the last client left/);
});

test("nothing wanted: idle without the IMU; setting an address starts it", { timeout: 60_000 }, async () => {
  const r = makeRoot();
  await startHub(r);
  const { p, exited } = start(r, "menu");
  await until(() => existsSync(join(r.run, "opentrack/status")), 4000, "status");
  await sleep(500);
  assert.equal(mcu(r), "", "no subscription without a destination");
  assert.match(readFileSync(join(r.run, "opentrack/status"), "utf8"), /value=Idle/);
  const udp = await udpPort();
  let n = 0;
  udp.on("message", () => n++);
  writeFileSync(r.conf, `host=127.0.0.1\nport=${udp.address().port}\n`);
  await until(() => n >= 10, 6000, "datagrams after the setting");
  assert.equal(mcu(r), "on");
  writeFileSync(r.conf, "host=\n");
  await until(() => mcu(r) === "off", 6000, "MCU off after the address was cleared");
  p.kill("SIGTERM");
  assert.equal(await exited, 0);
  udp.close();
});

test("without a hub it waits and picks one up that starts later", { timeout: 60_000 }, async () => {
  const udp = await udpPort();
  const r = makeRoot(`host=127.0.0.1\nport=${udp.address().port}\n`);
  let n = 0;
  udp.on("message", () => n++);
  const { p, exited } = start(r, "menu");
  await until(() => /no head tracking until a hub answers/.test(log(r)), 4000, "log line");
  assert.match(readFileSync(join(r.run, "opentrack/status"), "utf8"), /value=Waiting for the hub/);
  assert.equal(n, 0);
  await startHub(r);
  await until(() => n >= 20, 8000, "datagrams from the late hub");
  p.kill("SIGTERM");
  assert.equal(await exited, 0);
  await until(() => mcu(r) === "off", 3000, "MCU off");
  udp.close();
});

test("recenter says so when nothing runs", () => {
  const r = makeRoot();
  assert.throws(() => execFileSync(OPENTRACK, ["recenter"], { env: r.env, stdio: "pipe" }), /opentrack is not running/);
});

test("send off: no UDP from the goggles, and the stream still serves", { timeout: 60_000 }, async () => {
  const udp = await udpPort();
  const r = makeRoot(`send=0\nhost=127.0.0.1\nport=${udp.address().port}\n`);
  await startHub(r);
  let n = 0;
  udp.on("message", () => n++);
  const { p, exited } = start(r, "menu");
  await until(() => /sending from the goggles is off/.test(log(r)), 4000, "log line");
  await sleep(500);
  assert.equal(n, 0);
  assert.equal(mcu(r), "", "nothing wants the data");
  const { c, yaw } = await streamClient(r);
  await until(() => yaw.length >= 20, 6000, "packets");
  assert.equal(n, 0);
  c.destroy();
  writeFileSync(r.conf, `send=1\nhost=127.0.0.1\nport=${udp.address().port}\n`);
  await until(() => n >= 10, 6000, "datagrams once sending is on");
  p.kill("SIGTERM");
  assert.equal(await exited, 0);
  udp.close();
});

test("serve stays without a client, a stream client ends it with the quit byte", { timeout: 60_000 }, async () => {
  const r = makeRoot();
  await startHub(r);
  const p = spawn(OPENTRACK, ["serve"], { env: r.env, stdio: "ignore" });
  procs.push(p);
  const exited = new Promise<number | null>((ok) => p.once("exit", (code) => ok(code)));
  await until(() => existsSync(join(r.run, "opentrack/ready")), 4000, "ready");
  assert.match(readFileSync(join(r.run, "opentrack/ready"), "utf8"), /^\d+\n$/);
  await sleep(1500);
  assert.equal(p.exitCode, null, "it stays with no client");
  const { c, yaw } = await streamClient(r);
  await until(() => yaw.length >= 20, 6000, "packets");
  c.destroy();
  await sleep(500);
  assert.equal(p.exitCode, null, "it stays after the client left");
  const again = await streamClient(r);
  again.c.write(QUIT);
  assert.equal(await exited, 0);
  await until(() => mcu(r) === "off", 3000, "MCU off");
  assert.ok(!existsSync(join(r.run, "opentrack/opentrack.pid")));
  assert.ok(!existsSync(join(r.run, "opentrack/ready")));
});
