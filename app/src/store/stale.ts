import type { KvsLike } from './kvs';
import { safeId } from './keys';

/**
 * Pack staleness, kept OUT of the case record so marking it never read-modify-writes the case
 * (which could lose the mark or undo a concurrent status / `deleting` write). Each mark is one
 * `set` of its own key `stale:<caseId>:<digits of at>` = at, with no read, so concurrent marks
 * commute. The pack is stale when any mark is later than the pack build time.
 * Keys are under the case prefix `stale:<caseId>:`, so deleteCaseData removes them.
 */
const stalePrefix = (caseId: string) => `stale:${safeId(caseId, 'case id')}:`;

export async function markPackStale(kvs: KvsLike, caseId: string, at: string): Promise<void> {
  await kvs.set(`${stalePrefix(caseId)}${at.replace(/[^0-9]/g, '')}`, at);
}

/** True if anything the pack depends on changed after `packBuiltAt` (ISO timestamp). */
export async function isPackStale(kvs: KvsLike, caseId: string, packBuiltAt: string): Promise<boolean> {
  return (await kvs.listByPrefix<string>(stalePrefix(caseId))).some((r) => typeof r.value === 'string' && r.value > packBuiltAt);
}

/** Drops marks at or before `packBuiltAt` (the pack build calls this after a rebuild to keep the list short). */
export async function clearStaleMarks(kvs: KvsLike, caseId: string, packBuiltAt: string): Promise<void> {
  for (const r of await kvs.listByPrefix<string>(stalePrefix(caseId))) if (!(typeof r.value === 'string' && r.value > packBuiltAt)) await kvs.delete(r.key);
}
