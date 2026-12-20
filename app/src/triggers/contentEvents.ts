import { forgeKvs } from '../store/kvs';
import { forgeConfluenceAsApp } from '../confluenceForge';
import { onContentEvent, parseContentEvent } from '../services/hold';

/**
 * Forge trigger for the eight content events (events listed in manifest.yml). Runs with no
 * user, so content is read asApp(). Logs ids and error names only, never content.
 */
export async function handler(payload: unknown): Promise<void> {
  const evt = parseContentEvent(payload);
  if (!evt) return;
  try {
    await onContentEvent(evt, { kvs: forgeKvs, api: forgeConfluenceAsApp() });
  } catch (e) {
    console.error(`hold: ${evt.kind} of content ${evt.contentId} failed (${e instanceof Error ? `${e.name}: ${e.message}` : 'error'}); the safety net will retry`);
    throw e;
  }
}
