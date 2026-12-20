import { forgeKvs } from '../store/kvs';
import { forgeConfluenceAsApp } from '../confluenceForge';
import { runRetention } from './retention';

/**
 * Forge scheduledTrigger entry point (manifest: dd-retention-daily, interval day). Runs with no user,
 * so Confluence is read asApp. Never throws: a failure is logged by name and the next day retries.
 */
export async function handler(): Promise<void> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const r = await runRetention(today, { kvs: forgeKvs, api: forgeConfluenceAsApp() });
    console.log(`retention: ${today} deleted ${r.deleted.length}, postponed ${r.postponed.length}, drift cases ${r.drift.casesChecked} pages ${r.drift.pagesChecked} events ${r.drift.events} unreadable ${r.drift.unreadable} complete ${r.drift.complete}, errors ${r.errors}`);
  } catch (e) {
    console.error(`retention: run failed (${e instanceof Error ? e.name : 'error'})`);
  }
}
