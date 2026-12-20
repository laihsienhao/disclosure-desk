import type { KvsLike } from './kvs';
import type { Item } from './types';
import type { Override } from '../engine/policy';
import { idxKey, safeId } from './keys';

const key = (caseId: string, contentId: string) => `item:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}`;

/**
 * Insert, or merge into an existing item. On merge ONLY `reasons` changes (set union);
 * pinnedVersion, decision, overrides, spans and everything else keep their stored values.
 * Also writes the content index entry (idx:<contentId>:<caseId>) BEFORE the item, so an item never
 * exists unindexed (a dangling index entry is harmless: the trigger skips it).
 */
export async function upsertItem(kvs: KvsLike, item: Item): Promise<{ item: Item; created: boolean }> {
  const k = key(item.caseId, item.contentId);
  await kvs.set(idxKey(item.contentId, item.caseId), { caseId: item.caseId });
  const cur = await kvs.get<Item>(k);
  if (!cur) { await kvs.set(k, item); return { item, created: true }; }
  const reasons = [...new Set([...cur.reasons, ...item.reasons])];
  const merged: Item = { ...cur, reasons };
  await kvs.set(k, merged);
  return { item: merged, created: false };
}

/**
 * Hold-owned fields (`snapshotKeys`, `unavailable`) are written by the hold (trigger / safety net)
 * while reviewers may hold an older copy of the item. Field ownership keeps a stale copy from
 * undoing the hold: a stored snapshot always wins (and then `unavailable` is cleared), and
 * `unavailable` only ever comes from the stored record. A caller may ADD snapshotKeys (search's
 * eager comment snapshot) but never remove them.
 */
function keepHoldFields(stored: Item, next: Item): Item {
  const out: Item = { ...next };
  const keys = stored.snapshotKeys?.length ? stored.snapshotKeys : next.snapshotKeys?.length ? next.snapshotKeys : undefined;
  if (keys) { out.snapshotKeys = keys; delete out.unavailable; return out; }
  delete out.snapshotKeys;
  if (stored.unavailable !== undefined) out.unavailable = stored.unavailable; else delete out.unavailable;
  return out;
}

/** Whole-item write for reviewer actions (decision, overrides) and search repairs. Item must exist. Hold-owned fields are kept (see keepHoldFields). */
export async function saveItem(kvs: KvsLike, item: Item): Promise<void> {
  const k = key(item.caseId, item.contentId);
  const cur = await kvs.get<Item>(k);
  if (!cur) throw new Error(`item not found: ${item.contentId}`);
  await kvs.set(k, keepHoldFields(cur, item));
}

/**
 * Hold-only write: re-reads the item and changes only the hold-owned fields, so the window in which
 * it can overwrite a concurrent reviewer write is one get/set pair. `unavailable: null` clears it.
 * Returns the written item, or undefined if the item no longer exists.
 */
export async function patchItemHold(kvs: KvsLike, caseId: string, contentId: string, patch: { snapshotKeys?: string[]; unavailable?: string | null }): Promise<Item | undefined> {
  const k = key(caseId, contentId);
  const cur = await kvs.get<Item>(k);
  if (!cur) return undefined;
  const next: Item = { ...cur };
  if (patch.snapshotKeys?.length) { next.snapshotKeys = patch.snapshotKeys; delete next.unavailable; }
  else if (patch.unavailable === null) delete next.unavailable;
  else if (patch.unavailable !== undefined && !next.snapshotKeys?.length) next.unavailable = patch.unavailable;
  await kvs.set(k, next);
  return next;
}
export const getItem = (kvs: KvsLike, caseId: string, contentId: string) => kvs.get<Item>(key(caseId, contentId));
export async function listItems(kvs: KvsLike, caseId: string): Promise<Item[]> {
  return (await kvs.listByPrefix<Item>(`item:${safeId(caseId, 'case id')}:`)).map((r) => r.value);
}

/** The only item fields a reviewer write may change. Everything else (hold fields, search fields) is untouched. */
export interface ReviewPatch { decision?: Item['decision']; withholdReason?: string | null; requesterReason?: string | null; ambiguousConfirmed?: boolean; overrides?: Override[] }

/**
 * Reviewer write (decision, reason, subject confirmation, overrides). Re-reads the stored item and
 * changes only the review fields, so `snapshotKeys`, `unavailable` and anything else written by the
 * hold or by search in the meantime survive (same one get/set window as patchItemHold). `fn` gets the
 * stored item and returns the patch (or throws to refuse). Returns the item before and after.
 */
export async function updateItemReview(kvs: KvsLike, caseId: string, contentId: string, fn: (cur: Item) => ReviewPatch): Promise<{ before: Item; after: Item }> {
  const k = key(caseId, contentId);
  const cur = await kvs.get<Item>(k);
  if (!cur) throw new Error(`item not found: ${contentId}`);
  const patch = fn(cur);
  const next: Item = { ...cur };
  if (patch.decision !== undefined) next.decision = patch.decision;
  if (patch.withholdReason === null) delete next.withholdReason;
  else if (patch.withholdReason !== undefined) next.withholdReason = patch.withholdReason;
  if (patch.requesterReason === null) delete next.requesterReason;
  else if (patch.requesterReason !== undefined) next.requesterReason = patch.requesterReason;
  if (patch.ambiguousConfirmed !== undefined) next.ambiguousConfirmed = patch.ambiguousConfirmed;
  if (patch.overrides !== undefined) next.overrides = patch.overrides;
  await kvs.set(k, next);
  return { before: cur, after: next };
}
