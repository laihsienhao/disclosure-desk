/** Ids are embedded in ':'-delimited keys, so they must not contain ':' (it would break prefix scans). */
export function safeId(id: string, what: string): string {
  if (!id || id.includes(':')) throw new Error(`invalid ${what}: ${JSON.stringify(id)}`);
  return id;
}

export const caseKey = (id: string) => `case:${safeId(id, 'case id')}`;
export const casePrefixes = (caseId: string): string[] => {
  safeId(caseId, 'case id');
  return ['item', 'run', 'hold', 'prop', 'audit', 'snap', 'snapmeta', 'srch', 'spans', 'stale', 'people', 'packrun'].map((p) => `${p}:${caseId}:`);
};
export const snapKey = (caseId: string, contentId: string, n: number) =>
  `snap:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}:${n}`;
/** Snapshot completion marker `{count, version}`, written after the last chunk, so a half-written snapshot is never served. */
export const snapMetaKey = (caseId: string, contentId: string) =>
  `snapmeta:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}`;
/** Chunk n of an item's span list, when it is too large to store inline on the item. */
export const spansKey = (caseId: string, contentId: string, n: number) =>
  `spans:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}:${n}`;
/**
 * Content index: one key per (content, case), so a trigger (which has only a content id) finds the
 * cases holding that content with one prefix query. Written by upsertItem; removed by deleteCaseData.
 */
export const idxKey = (contentId: string, caseId: string) => `idx:${safeId(contentId, 'content id')}:${safeId(caseId, 'case id')}`;
export const idxPrefix = (contentId: string) => `idx:${safeId(contentId, 'content id')}:`;
export const SETTINGS_KEY = 'settings';

let seq = 0;
/** Sortable, unique-within-process id: ISO time + counter. */
export function newId(now: string = new Date().toISOString()): string {
  seq = (seq + 1) % 1_000_000;
  const rnd = (globalThis as { crypto?: { randomUUID(): string } }).crypto?.randomUUID().slice(0, 8) ?? Math.random().toString(36).slice(2, 10);
  return `${now.replace(/[^0-9]/g, '')}-${String(seq).padStart(6, '0')}-${rnd}`;
}
/** The case's accumulated known-people names (display names of other people around the found content). */
export const peopleKey = (caseId: string) => `people:${safeId(caseId, 'case id')}:all`;
/** Names the case team (or the sample loader) added by hand: merged with the harvested set wherever names are detected. */
export const extraPeopleKey = (caseId: string) => `people:${safeId(caseId, 'case id')}:extra`;
