<script lang="ts">
  // OpenTrack panel: the goggles' settings (where they send UDP), the PC program that relays the
  // head orientation to OpenTrack on this computer (desktop app), and a live pose view. The pose
  // comes from that program, or in a browser from the link stream in this page. One of the two at
  // a time: each starts the goggles' program, which serves one of them.
  import { onDestroy, onMount } from "svelte";
  import type { HostProgram, PanelClient } from "#tg/panel";
  import { PoseView } from "./posegfx.ts";
  import Settings from "./Settings.svelte";
  import { DEFAULT_PORT, DEFAULT_RELAY_HOST, forEachLine, parsePoseLine, portError, relayArgs, relayHostError } from "./settings.ts";
  import { Packets, poseOf, RECENTER, type Pose } from "./wire.ts";

  let { client }: { client: PanelClient } = $props();
  const RELAY_HOST_KEY = "relay_host", RELAY_PORT_KEY = "relay_port";
  const STATE_FILE = "/data/tinkerglass/run/opentrack/opentrack.pid";
  const MENU_TOGGLE = 0, MENU_RECENTER = 1;
  const READOUT_MS = 100, STOP_GRACE_MS = 1500, RETRY_MS = 2000;
  const encoder = new TextEncoder();

  type Phase = "idle" | "waiting" | "starting" | "preview" | "relay";
  let phase = $state<Phase>("idle");
  let note = $state("");
  let reading = $state<Pose | null>(null);
  let canvas: HTMLCanvasElement | undefined = $state();
  let view: PoseView | null = null;
  $effect(() => { if (canvas && !view) view = new PoseView(canvas); });

  let relayHost = $state(DEFAULT_RELAY_HOST), relayPort = $state(DEFAULT_PORT);
  const relayHostProblem = $derived(relayHostError(relayHost.trim()) && "Must be a host name or an address.");
  const relayPortProblem = $derived(portError(relayPort.trim()) && "Must be a port from 1 to 65535.");

  let destroyed = false, closing = false, shown = 0;
  // the preview watches for the program on the goggles until the user stops it or a relay starts;
  // a new watch (a higher generation) ends the older one
  let auto = true, generation = 0;
  let program: HostProgram | null = null;
  let stdin: WritableStreamDefaultWriter<Uint8Array> | null = null;

  onMount(async () => {
    const [h, p] = await Promise.all([RELAY_HOST_KEY, RELAY_PORT_KEY].map((k) => client.getPreference(k).catch(() => null)));
    if (h && !relayHostError(h)) relayHost = h;
    if (p && !portError(p)) relayPort = p;
    void watch();
  });

  function show(p: Pose) {
    view?.set(p.yaw, p.pitch, p.roll);
    const now = performance.now();
    if (now - shown >= READOUT_MS) { shown = now; reading = p; }
  }

  function over(why: string) {
    if (destroyed) return;
    phase = "idle";
    if (why) note = why;
    clearPose();
  }

  function clearPose() {
    view?.reset();
    reading = null;
  }

  const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
  /** The switch's state file (mod.json menu `state`) exists while the program runs. */
  const running = () => client.readFile(STATE_FILE).then(() => true, () => false);

  /** Reads the open stream until it ends; why it did, "" when this panel closed it. */
  async function read(): Promise<string> {
    const packets = new Packets();
    let why = "";
    try {
      for (;;) for (const p of packets.push(await client.stream.recv())) show(poseOf(p));
    } catch (e) { if (!closing) why = `The stream ended: ${(e as Error).message}`; }
    await client.stream.close().catch(() => {});
    return why;
  }

  /** Shows the pose whenever the program runs on the goggles (a switch on its page, a host's start): waits, and tries
   *  again every RETRY_MS, while nothing else uses the panel's stream. It never starts the program itself. */
  async function watch() {
    const mine = ++generation;
    const mineStill = () => !destroyed && auto && mine === generation && (phase === "idle" || phase === "waiting");
    while (mineStill()) {
      phase = "waiting";
      if (await running() && mineStill()) {
        closing = false;
        let opened = true;
        try { await client.stream.open(); } catch { opened = false; }
        if (opened && mineStill()) {
          note = "";
          phase = "preview";
          const why = await read();
          if (mine !== generation) return;
          clearPose();
          phase = "waiting";
          if (why) note = why;
          continue;
        }
        if (opened) { await client.stream.close().catch(() => {}); return; }
      }
      if (mineStill()) await sleep(RETRY_MS);
    }
    if (mine === generation && !destroyed && phase === "waiting") phase = "idle";
  }

  /** Starts the program on the goggles (as a tap on its switch would not: it ends with its last client) and shows its pose. */
  async function startPreview() {
    auto = true;
    const mine = ++generation;
    note = ""; phase = "starting"; closing = false;
    try {
      const { pid } = await client.launch(MENU_TOGGLE);
      await client.stream.open({ pid });
    } catch (e) { over(e instanceof Error ? e.message : String(e)); void watch(); return; }
    if (destroyed) { void client.stream.close().catch(() => {}); return; }
    phase = "preview";
    const why = await read();
    if (mine !== generation) return;
    clearPose();
    phase = "waiting";
    if (why) note = why;
    void watch();
  }

  async function startRelay() {
    if (!client.launchHost || relayHostProblem || relayPortProblem) return;
    auto = false; generation++;
    if (phase === "preview") { closing = true; await client.stream.close().catch(() => {}); }
    note = ""; phase = "starting"; closing = false;
    const h = relayHost.trim(), p = relayPort.trim();
    void client.setPreference(RELAY_HOST_KEY, h).catch(() => {});
    void client.setPreference(RELAY_PORT_KEY, p).catch(() => {});
    let last = "";
    try {
      const run = program = await client.launchHost(relayArgs(h, p));
      stdin = run.stdin.getWriter();
      stdin.closed.catch(() => {});
      phase = "relay";
      void forEachLine(run.stdout, (line) => { const pose = parsePoseLine(line); if (pose) show(pose); }).catch(() => {});
      void forEachLine(run.stderr, (line) => { if (line.trim()) last = line.trim(); }).catch(() => {});
      const code = await run.exited;
      program = stdin = null;
      over(closing ? "" : last || `The program ended (${code ?? "killed"}).`);
    } catch (e) {
      program = stdin = null;
      over(e instanceof Error ? e.message : String(e));
    }
    auto = true;
    if (!destroyed) void watch();
  }

  async function stop() {
    closing = true;
    if (phase === "preview") { auto = false; await client.stream.close().catch(() => {}); return; }
    const run = program;
    if (!run) return;
    await stdin?.write(encoder.encode("q")).catch(() => {});
    setTimeout(() => void run.kill().catch(() => {}), STOP_GRACE_MS);
  }

  async function recenter() {
    try {
      if (phase === "preview") await client.stream.send(RECENTER);
      else if (phase === "relay") await stdin?.write(encoder.encode("r"));
      else if (await running()) await client.launch(MENU_RECENTER);
      else note = "Recenter: OpenTrack is not running. Switch it on (More → tinkerglass → Mods → OpenTrack) or start the relay.";
    } catch (e) { note = `Recenter failed: ${(e as Error).message}`; }
  }

  onDestroy(() => {
    destroyed = closing = true;
    generation++;
    void client.stream.close().catch(() => {});
    void program?.kill().catch(() => {});
  });

  const waiting = $derived(phase === "idle" || phase === "waiting");
  const relayBusy = $derived(phase === "starting" || phase === "relay");
  const pill = $derived(
    phase === "relay" ? { tone: "ok", text: "Relaying" }
    : phase === "preview" ? { tone: "ok", text: "Streaming" }
    : phase === "starting" ? { tone: "warn", text: "Starting" }
    : phase === "waiting" ? { tone: "idle", text: "Waiting for the goggles" }
    : { tone: "idle", text: "Idle" },
  );
  const fmt = (v: number | undefined) => v === undefined ? "–" : `${v.toFixed(1)}°`;
</script>

<div class="stack ot">
  <div class="row between">
    <p class="small muted lead">
      The goggles' head orientation as OpenTrack's “UDP over network” input: sent by the goggles over the network, or relayed
      from this computer over USB.
    </p>
    <span class="pill {pill.tone}" role="status"><span class="dot" class:live={phase === "relay" || phase === "preview"}></span>{pill.text}</span>
  </div>

  <section class="card flat" aria-labelledby="ot-goggles">
    <span class="eyebrow" id="ot-goggles">From the goggles</span>
    <p class="small muted">With OpenTrack switched on (More → tinkerglass → Mods → OpenTrack) the goggles send UDP to this address, over any network they share with the PC.</p>
    <Settings {client} onerror={(m) => { note = m; }} />
  </section>

  <section class="card flat" aria-labelledby="ot-usb">
    <span class="eyebrow" id="ot-usb">Over USB, from this computer</span>
    {#if client.launchHost}
      <p class="small muted">Runs <code>tg run opentrack</code> here: it reads the goggles' stream over USB and sends each sample as UDP to OpenTrack. It ends with this panel; the first start downloads the program and asks once.</p>
      <div class="stack fields">
        <div class="field">
          <label class="small">Send to
            <input type="text" bind:value={relayHost} disabled={relayBusy} autocomplete="off" spellcheck="false" aria-invalid={!!relayHostProblem} />
          </label>
          {#if relayHostProblem}<span class="small bad" role="alert">{relayHostProblem}</span>{/if}
          <span class="small muted">Where OpenTrack listens: this computer (127.0.0.1) or another one.</span>
        </div>
        <div class="field">
          <label class="small">UDP port
            <input type="text" bind:value={relayPort} disabled={relayBusy} inputmode="numeric" autocomplete="off" aria-invalid={!!relayPortProblem} />
          </label>
          {#if relayPortProblem}<span class="small bad" role="alert">{relayPortProblem}</span>{/if}
          <span class="small muted">OpenTrack's “UDP over network” port, 4242 by default.</span>
        </div>
      </div>
      <div class="row">
        {#if phase === "relay"}
          <button onclick={stop}>Stop relay</button>
        {:else}
          <button class="primary" onclick={startRelay} disabled={relayBusy || !!relayHostProblem || !!relayPortProblem}>
            {phase === "starting" ? "Starting…" : "Start relay"}
          </button>
        {/if}
      </div>
    {:else}
      <p class="small muted">The relay to OpenTrack on this computer runs in the tinkerglass desktop app, or from a terminal with <code>tg run opentrack</code>. This page can still show the head's pose.</p>
    {/if}
  </section>

  <section class="card flat" aria-labelledby="ot-pose">
    <span class="eyebrow" id="ot-pose">Head pose</span>
    <div class="pose">
      <canvas bind:this={canvas} width="160" height="120" class:dim={phase !== "preview" && phase !== "relay"} aria-label="Head pose"></canvas>
      <dl class="mono small readout" class:dim={!reading}>
        <dt>yaw</dt><dd>{fmt(reading?.yaw)}</dd>
        <dt>pitch</dt><dd>{fmt(reading?.pitch)}</dd>
        <dt>roll</dt><dd>{fmt(reading?.roll)}</dd>
      </dl>
    </div>
    <div class="row actions">
      {#if phase === "preview"}
        <button onclick={stop}>Stop preview</button>
      {:else if phase !== "relay"}
        <button onclick={startPreview} disabled={phase === "starting"}>{phase === "starting" ? "Starting…" : waiting ? "Start OpenTrack on the goggles" : "Show the pose"}</button>
      {/if}
      <button onclick={recenter} disabled={phase === "starting"}>Recenter</button>
    </div>
    {#if phase === "waiting"}
      <p class="small muted center" role="status">Waiting for OpenTrack on the goggles. The pose appears when it runs: switch it on (More → tinkerglass → Mods → OpenTrack), or start it here.</p>
    {:else if phase === "idle"}
      <p class="small muted center">Not watching. Start OpenTrack on the goggles to see the pose.</p>
    {/if}
    <p class="small muted">Recenter makes where the head points now straight ahead (yaw has no fixed zero; pitch and roll follow gravity).</p>
  </section>

  {#if note}<div class="note warn small" role="status">{note}</div>{/if}
</div>

<style>
  .ot { min-width: 0; }
  .lead { flex: 1 1 320px; }
  .fields { gap: 14px; }
  .field { display: grid; gap: 4px; max-width: 460px; }
  label.small { display: grid; gap: 5px; font-weight: 560; }
  input[aria-invalid="true"] { border-color: var(--bad); }
  .bad { color: var(--bad); }
  .pose { display: grid; justify-items: center; gap: 12px; }
  canvas { width: 80%; min-width: 160px; aspect-ratio: 4 / 3; height: auto; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--surface-2); }
  .readout { display: grid; grid-template-columns: auto 5.5em; gap: 2px 14px; margin: 0; }
  .readout dt { color: var(--muted); }
  .readout dd { margin: 0; text-align: right; }
  .actions { justify-content: center; }
  .center { text-align: center; }
  .dim { opacity: 0.55; }
</style>
