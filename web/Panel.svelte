<script lang="ts">
  // OpenTrack panel: where the goggles send the head orientation (their settings), a live view of
  // it over the link stream, and the PC program that relays it to OpenTrack on this computer
  // (desktop app). One of the preview and the relay at a time: each starts the goggles' program,
  // which serves one of them.
  import { onDestroy, onMount } from "svelte";
  import type { HostProgram, PanelClient } from "#tg/panel";
  import { PoseView } from "./posegfx.ts";
  import {
    addressError, DEFAULT_PORT, DEFAULT_RELAY_HOST, forEachLine, parsePoseLine, portError, relayArgs, relayHostError,
  } from "./settings.ts";
  import { Packets, poseOf, RECENTER, type Pose } from "./wire.ts";

  let { client }: { client: PanelClient } = $props();
  const RELAY_HOST_KEY = "relay_host", RELAY_PORT_KEY = "relay_port";
  const MENU_TOGGLE = 0, MENU_RECENTER = 1;
  const READOUT_MS = 100;

  type Phase = "idle" | "starting" | "preview" | "relay";
  let phase = $state<Phase>("idle");
  let note = $state("");
  let reading = $state<Pose | null>(null);
  let canvas: HTMLCanvasElement | undefined = $state();
  let view: PoseView | null = null;
  $effect(() => { if (canvas && !view) view = new PoseView(canvas); });

  // the goggles' own settings
  let host = $state(""), port = $state(DEFAULT_PORT);
  let saved = $state({ host: "", port: DEFAULT_PORT });
  let saving = $state(false), savedNote = $state("");
  const hostError = $derived(addressError(host.trim()));
  const portProblem = $derived(portError(port.trim()));
  const dirty = $derived(host.trim() !== saved.host || port.trim() !== saved.port);

  // the PC program's destination
  let relayHost = $state(DEFAULT_RELAY_HOST), relayPort = $state(DEFAULT_PORT);
  const relayHostProblem = $derived(relayHostError(relayHost.trim()));
  const relayPortProblem = $derived(portError(relayPort.trim()));

  let destroyed = false;
  let shown = 0;
  let program: HostProgram | null = null;
  let stdin: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let closing = false;

  onMount(async () => {
    try {
      const c = await client.getConfig();
      host = saved.host = c.host ?? "";
      port = saved.port = c.port || DEFAULT_PORT;
    } catch (e) { note = `Cannot read the settings: ${(e as Error).message}`; }
    const [h, p] = await Promise.all([RELAY_HOST_KEY, RELAY_PORT_KEY].map((k) => client.getPreference(k).catch(() => null)));
    if (h && !relayHostError(h)) relayHost = h;
    if (p && !portError(p)) relayPort = p;
  });

  async function save() {
    if (hostError || portProblem) return;
    saving = true; savedNote = "";
    const values = { host: host.trim(), port: port.trim() };
    try {
      await client.setConfig(values);
      saved = values;
      savedNote = values.host ? `The goggles send to ${values.host}:${values.port} while OpenTrack is on.` : "The goggles send no UDP.";
    } catch (e) { savedNote = `Not saved: ${(e as Error).message}`; }
    finally { saving = false; }
  }

  function show(p: Pose) {
    view?.set(p.yaw, p.pitch, p.roll);
    const now = performance.now();
    if (now - shown >= READOUT_MS) { shown = now; reading = p; }
  }

  function over(why: string) {
    if (!destroyed) { phase = "idle"; if (why) note = why; }
    view?.reset();
    reading = null;
  }

  // ---- the link stream, in this page ----
  async function startPreview() {
    note = ""; phase = "starting"; closing = false;
    try {
      const { pid } = await client.launch(MENU_TOGGLE);
      await client.stream.open({ pid });
    } catch (e) { over(e instanceof Error ? e.message : String(e)); return; }
    if (destroyed) { void client.stream.close().catch(() => {}); return; }
    phase = "preview";
    const packets = new Packets();
    let why = "";
    try {
      for (;;) for (const p of packets.push(await client.stream.recv())) show(poseOf(p));
    } catch (e) { if (!closing) why = `the stream ended: ${(e as Error).message}`; }
    await client.stream.close().catch(() => {});
    over(why);
  }

  // ---- the PC program ----
  async function startRelay() {
    if (!client.launchHost || relayHostProblem || relayPortProblem) return;
    note = ""; phase = "starting"; closing = false;
    const h = relayHost.trim(), p = relayPort.trim();
    void client.setPreference(RELAY_HOST_KEY, h).catch(() => {});
    void client.setPreference(RELAY_PORT_KEY, p).catch(() => {});
    let last = "";
    try {
      const run = await client.launchHost(relayArgs(h, p));
      program = run;
      stdin = run.stdin.getWriter();
      stdin.closed.catch(() => {});
      phase = "relay";
      void forEachLine(run.stdout, (line) => { const pose = parsePoseLine(line); if (pose) show(pose); }).catch(() => {});
      void forEachLine(run.stderr, (line) => { if (line.trim()) last = line.trim(); }).catch(() => {});
      const code = await run.exited;
      program = null; stdin = null;
      over(closing ? "" : last || `the program ended (${code ?? "killed"})`);
    } catch (e) {
      program = null; stdin = null;
      over(e instanceof Error ? e.message : String(e));
    }
  }

  async function stop() {
    closing = true;
    if (phase === "preview") await client.stream.close().catch(() => {});
    else if (program) {
      const run = program;
      await stdin?.write(new TextEncoder().encode("q")).catch(() => {});
      setTimeout(() => void run.kill().catch(() => {}), 1500);
    }
  }

  async function recenter() {
    try {
      if (phase === "preview") await client.stream.send(RECENTER);
      else if (phase === "relay") await stdin?.write(new TextEncoder().encode("r"));
      else await client.launch(MENU_RECENTER);
    } catch (e) { note = `Recenter failed${phase === "idle" ? " (is OpenTrack switched on?)" : ""}: ${(e as Error).message}`; }
  }

  onDestroy(() => {
    destroyed = true;
    closing = true;
    void client.stream.close().catch(() => {});
    void program?.kill().catch(() => {});
  });

  const busy = $derived(phase !== "idle");
  const fmt = (v: number) => v.toFixed(1).padStart(6, "\u2007");
</script>

<div class="stack tight">
  <p class="small muted">
    The goggles' head orientation as OpenTrack's “UDP over network” input. Switch OpenTrack on (More → tinkerglass → Mods → OpenTrack)
    to send from the goggles, or relay it over USB from this page.
  </p>

  <section class="stack tight" aria-labelledby="ot-goggles">
    <strong id="ot-goggles">Send from the goggles</strong>
    <div class="row small">
      <label>PC address
        <input bind:value={host} placeholder="192.168.4.2" size="16" inputmode="decimal" disabled={saving} aria-invalid={!!hostError} />
      </label>
      <label>UDP port
        <input bind:value={port} size="6" inputmode="numeric" disabled={saving} aria-invalid={!!portProblem} />
      </label>
      <button onclick={save} disabled={saving || !dirty || !!hostError || !!portProblem}>{saving ? "Saving…" : "Save"}</button>
    </div>
    {#if hostError && host.trim()}<div class="small warn" role="alert">PC address must be {hostError}.</div>{/if}
    {#if portProblem}<div class="small warn" role="alert">UDP port must be {portProblem}.</div>{/if}
    <p class="small muted">The IPv4 address of the PC that runs OpenTrack, on a network it shares with the goggles (Network mod, or USB's). Empty: no UDP from the goggles. It has no password or encryption. Changes apply within a second.</p>
    {#if savedNote}<div class="small" role="status">{savedNote}</div>{/if}
  </section>

  <section class="stack tight" aria-labelledby="ot-usb">
    <strong id="ot-usb">Over USB</strong>
    {#if client.launchHost}
      <div class="row small">
        <label>Send to
          <input bind:value={relayHost} size="16" disabled={busy} aria-invalid={!!relayHostProblem} />
        </label>
        <label>UDP port
          <input bind:value={relayPort} size="6" inputmode="numeric" disabled={busy} aria-invalid={!!relayPortProblem} />
        </label>
        {#if phase === "relay"}
          <button onclick={stop}>Stop</button>
        {:else}
          <button class="primary" onclick={startRelay} disabled={busy || !!relayHostProblem || !!relayPortProblem}>{phase === "starting" ? "Starting…" : "Start relay"}</button>
        {/if}
      </div>
      {#if relayHostProblem}<div class="small warn" role="alert">“Send to” must be {relayHostProblem}.</div>{/if}
      {#if relayPortProblem}<div class="small warn" role="alert">UDP port must be {relayPortProblem}.</div>{/if}
      <p class="small muted">Runs <code>tg run opentrack</code> on this computer: it reads the goggles' stream over USB and sends each sample as UDP to OpenTrack ({relayHost.trim() || "…"}:{relayPort.trim() || "…"}). It ends with this panel. The first start downloads the program and asks once.</p>
    {:else}
      <p class="small muted">The relay to OpenTrack on this computer runs in the tinkerglass desktop app, or with <code>tg run opentrack</code>. This page can show the head's pose below.</p>
    {/if}
    <div class="row small">
      {#if phase === "preview"}
        <button onclick={stop}>Stop preview</button>
      {:else}
        <button onclick={startPreview} disabled={busy}>{phase === "starting" ? "Starting…" : "Show the pose here"}</button>
      {/if}
      <button onclick={recenter} disabled={phase === "starting"}>Recenter</button>
    </div>
  </section>

  <div class="row">
    <canvas bind:this={canvas} width="160" height="120" class:dim={phase !== "preview" && phase !== "relay"} aria-label="Head pose"></canvas>
    {#if reading}
      <div class="mono small" aria-live="off">
        <div>yaw {fmt(reading.yaw)}°</div>
        <div>pitch {fmt(reading.pitch)}°</div>
        <div>roll {fmt(reading.roll)}°</div>
      </div>
    {/if}
  </div>
  {#if note}<div class="note warn small" role="status">{note}</div>{/if}
</div>

<style>
  .tight { gap: 8px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  canvas { width: 160px; height: 120px; border: 1px solid var(--line, #333); border-radius: 6px; }
  .dim { opacity: 0.6; }
</style>
