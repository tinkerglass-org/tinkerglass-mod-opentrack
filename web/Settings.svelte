<script lang="ts">
  // The mod's settings from its manifest, laid out like the app's generic settings form (fields,
  // help under each, a bar with Discard and Save while something is unsaved), with this mod's checks.
  import { onMount } from "svelte";
  import type { PanelClient } from "#tg/panel";
  import { addressError, portError } from "./settings.ts";

  let { client, onerror }: { client: PanelClient; onerror?: (message: string) => void } = $props();

  const fields = $derived(Object.entries(client.manifest.config ?? {}));
  const check: Record<string, (v: string) => string | null> = {
    host: (v) => { const e = addressError(v); return e && `Must be ${e}.`; },
    port: (v) => { const e = portError(v); return e && `Must be ${e}.`; },
  };

  let saved = $state<Record<string, string>>({});
  let values = $state<Record<string, string>>({});
  let ready = $state(false);
  let saving = $state(false);
  let justSaved = $state(false);
  let failure = $state("");

  const trimmed = (k: string) => (values[k] ?? "").trim();
  const problems = $derived(Object.fromEntries(fields.map(([k]) => [k, check[k]?.(trimmed(k)) ?? null])));
  const dirty = $derived(fields.some(([k]) => trimmed(k) !== saved[k]));
  const invalid = $derived(fields.some(([k]) => problems[k]));

  onMount(async () => {
    try {
      const c = await client.getConfig();
      for (const [k, f] of fields) saved[k] = c[k] ?? String(f.default ?? "");
      values = { ...saved };
      ready = true;
    } catch (e) { onerror?.(`Cannot read the settings: ${(e as Error).message}`); }
  });

  async function save() {
    if (invalid || saving) return;
    saving = true; failure = ""; justSaved = false;
    const next = Object.fromEntries(fields.map(([k]) => [k, trimmed(k)]));
    try {
      await client.setConfig(next);
      saved = next;
      values = { ...next };
      justSaved = true;
    } catch (e) { failure = `Not saved: ${(e as Error).message}`; }
    finally { saving = false; }
  }

  const discard = () => { values = { ...saved }; failure = ""; };
</script>

{#if ready}
  <!-- not a <form>: the panel's frame is sandboxed without allow-forms, which blocks a submit before its event -->
  <div class="stack fields" role="group" aria-label="Settings">
    {#each fields as [key, f] (key)}
      <div class="field">
        <label class="small">{f.label}
          <input id="ot-{key}" type="text" bind:value={values[key]} disabled={saving} autocomplete="off" spellcheck="false"
            inputmode={key === "port" ? "numeric" : "decimal"} placeholder={key === "host" ? "192.168.4.2" : undefined}
            aria-invalid={!!problems[key]} aria-describedby="ot-{key}-help" oninput={() => { justSaved = false; }}
            onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); void save(); } }} />
        </label>
        {#if problems[key]}<span class="small bad" role="alert">{problems[key]}</span>{/if}
        {#if f.help}<span class="small muted" id="ot-{key}-help">{f.help}</span>{/if}
      </div>
    {/each}

    {#if dirty}
      <div class="save-bar">
        <span class="small">You have unsaved changes.</span>
        <div class="row">
          <button type="button" class="ghost" onclick={discard} disabled={saving}>Discard</button>
          <button type="button" class="primary" onclick={() => void save()} disabled={saving || invalid}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    {:else if justSaved}
      <p class="small save-hint"><span class="pill ok">Saved</span> The goggles apply it within a second.</p>
    {:else}
      <p class="small muted save-hint">Changes are saved only when you click Save.</p>
    {/if}
    {#if failure}<p class="small bad" role="alert">{failure}</p>{/if}
  </div>
{:else}
  <p class="small muted" role="status">Loading…</p>
{/if}

<style>
  .fields { gap: 14px; }
  .field { display: grid; gap: 4px; max-width: 460px; }
  label.small { display: grid; gap: 5px; font-weight: 560; }
  input[aria-invalid="true"] { border-color: var(--bad); }
  .bad { color: var(--bad); }
  .save-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px;
    padding: 12px 14px; border-radius: var(--r-sm); background: var(--warn-soft);
    border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent); }
  .save-hint { display: inline-flex; align-items: center; gap: 6px; padding-top: 2px; }
</style>
