// `tg run opentrack`: what mod.json's `host` runs on the PC. Starts the mod's program on the
// goggles, reads its link stream and sends each packet as a UDP datagram to OpenTrack.
// stdout has only what --print asks for; everything else goes to stderr.
import { createSocket } from "node:dgram";
import { connectCliUsb } from "#tg/cli/usblink.ts";
import type { ControlLink, LinkStream } from "#tg/core/link.ts";
import { parseOptions, USAGE, type Target } from "./options.ts";
import { decode, RECENTER, relay } from "./relay.ts";

const SERVICE = "opentrack";
const READY_MS = 8000;
const PRINT_MS = 100;

const log = (s: string) => void process.stderr.write(`${s}\n`);

async function start(link: ControlLink): Promise<LinkStream> {
  const { pid } = await link.launch({ entry: SERVICE, replace: true, readyTimeoutMs: READY_MS });
  return link.openStream(SERVICE, pid);
}

async function run(target: Target, print: boolean): Promise<string> {
  const link = await connectCliUsb("tg opentrack");
  if (!link) throw new Error("no goggles in the tinkerglass USB mode on USB, or their link is in use");
  const udp = createSocket("udp4");
  let stream: LinkStream | undefined;
  const stop = () => void stream?.close().catch(() => {});
  try {
    stream = await start(link);
    log(`head tracking to udp://${target.host}:${target.port} (r recenters, q ends)`);
    const input = (b: Buffer) => {
      for (const c of b.toString("latin1")) {
        if (c === "r") void stream?.send(RECENTER).catch(() => {});
        if (c === "q" || c === "\x03") stop();
      }
    };
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on("data", input).resume();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    let shown = 0;
    return await relay(stream, (p) => {
      udp.send(p, target.port, target.host, () => {});
      const now = Date.now();
      if (print && now - shown >= PRINT_MS) {
        shown = now;
        const [, , , yaw, pitch, roll] = decode(p);
        process.stdout.write(`yaw=${yaw.toFixed(2)} pitch=${pitch.toFixed(2)} roll=${roll.toFixed(2)}\n`);
      }
    });
  } finally {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    udp.close();
    await link.close().catch(() => {});
  }
}

async function main(argv: string[]): Promise<void> {
  const job = parseOptions(argv);
  if (job.do === "help") { process.stdout.write(USAGE); return; }
  log(`head tracking ended: ${await run(job.target, job.print)}`);
}

const code = await main(process.argv.slice(2)).then(() => 0, (e: Error) => { log(e.message); return 1; });
process.stdout.write("", () => process.exit(code));
setTimeout(() => process.exit(code), 2000).unref();
