<!-- TEMPORARY: see lib/library/bookcheck.ts. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { source } from '$lib/sources';
  import { rootFolder } from '$lib/library/root';
  import { runBookCheck, formatReport } from '$lib/library/bookcheck';
  import Icon from './Icon.svelte';

  let progress = $state('');
  let report = $state('');
  let copied = $state(false);
  let running = $state<AbortController | null>(null);
  onDestroy(() => running?.abort());

  async function run() {
    if (!$rootFolder || running) return;
    const ctl = new AbortController();
    running = ctl;
    report = '';
    progress = 'Starting…';
    try {
      const { readPdfDetails } = await import('$lib/reader/pdf-details');
      report = formatReport(
        await runBookCheck(
          source,
          $rootFolder,
          (read, size) => readPdfDetails(read, size, 6),
          (m) => (progress = m),
          ctl.signal,
          { epub: 0, pdf: 50 }, // the EPUBs were checked on 28 Dec 2026
        ),
      );
      progress = '';
    } catch (e) {
      progress = `Couldn’t run the check: ${(e as Error)?.message ?? e}`;
    } finally {
      running = null;
    }
  }

  async function copy() {
    await navigator.clipboard.writeText(report);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }
</script>

<section class="card">
  <h2>Check book details <span class="muted small">(temporary)</span></h2>
  <p class="small">
    Looks for the title and author of up to 50 of your PDFs: in their stored details, and in the text of their first six
    pages. Your books aren’t changed, and the report isn’t saved or sent anywhere. Keep this screen open while it runs.
  </p>
  <div class="actions">
    {#if running}
      <button class="secondary" onclick={() => running?.abort()}>Cancel</button>
    {:else}
      <button class="secondary" onclick={run} disabled={!$rootFolder}>Check book details</button>
    {/if}
    {#if report}
      <button class="secondary" onclick={copy}><Icon name={copied ? 'check' : 'copy'} size={16} /> {copied ? 'Copied' : 'Copy report'}</button>
    {/if}
  </div>
  {#if progress}<p class="small" role="status">{progress}</p>{/if}
  {#if report}
    <p class="small muted">The report includes book titles and authors.</p>
    <pre>{report}</pre>
  {/if}
</section>

<style>
  h2 { font-size: 1.05rem; margin: 0 0 0.5rem; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  pre { margin: 0; max-height: 60vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.8rem; user-select: text; }
</style>
