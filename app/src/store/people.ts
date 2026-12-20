import type { KvsLike } from './kvs';
import { extraPeopleKey, peopleKey } from './keys';

/** Cap matching search's MAX_KNOWN_PEOPLE. */
const MAX = 4000;
/** Cap on names added by hand (or seeded by the sample loader). */
export const MAX_EXTRA_PEOPLE = 500;

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

/** Union, case-insensitive, trimmed, first spelling kept. */
function union(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of lists.flat()) {
    const name = n.trim();
    const k = name.toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

/**
 * The names a search HARVESTED (authors, editors, @mentions of found content).
 * `undefined` = never saved (old case, or a search run that never finished): the set is unknown, not empty. `[]` = saved, no names.
 */
export async function loadKnownPeople(kvs: KvsLike, caseId: string): Promise<string[] | undefined> {
  return strings(await kvs.get<string[]>(peopleKey(caseId)));
}

/** Merges names into the harvested set (union, case-insensitive). Written when a search run finishes. */
export async function saveKnownPeople(kvs: KvsLike, caseId: string, names: string[]): Promise<void> {
  await kvs.set(peopleKey(caseId), union((await loadKnownPeople(kvs, caseId)) ?? [], names).slice(0, MAX));
}

/** Names added to the case up front (by the case team, or the sample loader's fictional colleagues). Never undefined. */
export async function loadExtraPeople(kvs: KvsLike, caseId: string): Promise<string[]> {
  return strings(await kvs.get<string[]>(extraPeopleKey(caseId))) ?? [];
}

/** Adds names to the case's extra set (union, idempotent). Returns the names that were new. Callers validate first. */
export async function addExtraPeople(kvs: KvsLike, caseId: string, names: string[]): Promise<string[]> {
  const before = await loadExtraPeople(kvs, caseId);
  const next = union(before, names);
  if (next.length > MAX_EXTRA_PEOPLE) throw new Error(`A case can hold at most ${MAX_EXTRA_PEOPLE} added names.`);
  const had = new Set(before.map((n) => n.trim().toLowerCase()));
  const added = next.filter((n) => !had.has(n.toLowerCase()));
  if (added.length) await kvs.set(extraPeopleKey(caseId), next);
  return added;
}

/**
 * Every name to detect as a third party on this case: harvested ∪ extra. `incomplete` = the harvested
 * set was never saved (no search finished), which still blocks Disclose and the pack: extra names
 * alone do not prove the people around the found content are known.
 */
export async function loadCasePeople(kvs: KvsLike, caseId: string): Promise<{ names: string[]; incomplete: boolean }> {
  const harvested = await loadKnownPeople(kvs, caseId);
  return { names: union(harvested ?? [], await loadExtraPeople(kvs, caseId)), incomplete: harvested === undefined };
}
