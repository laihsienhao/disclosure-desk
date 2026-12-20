import type { KvsLike } from './kvs';
import type { Case } from './types';
import { caseKey, casePrefixes, idxKey, newId, safeId } from './keys';

export class CaseClosed extends Error {
  constructor() { super('This case is closed.'); this.name = 'CaseClosed'; }
}
export class CaseBeingDeleted extends Error {
  constructor() { super('This case is being deleted.'); this.name = 'CaseBeingDeleted'; }
}

const FIRST_NAME = /^[\p{L}][\p{L}'-]*$/u;

/** firstName is used unquoted in CQL, so it must be a single word of letters. */
export function validateSubject(subject: Case['subject']): void {
  if (subject.firstName !== undefined && subject.firstName !== '' && !FIRST_NAME.test(subject.firstName)) {
    throw new Error('Invalid first name: use a single word of letters (apostrophes and hyphens allowed).');
  }
}

export async function createCase(kvs: KvsLike, input: Omit<Case, 'id' | 'createdAt' | 'status' | 'packStale'> & Partial<Pick<Case, 'id' | 'createdAt' | 'status' | 'packStale'>>): Promise<Case> {
  validateSubject(input.subject);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const { deleting: _ignored, ...rest } = input as typeof input & { deleting?: boolean }; // only deleteCaseData may set the flag
  const c: Case = { status: 'open', packStale: false, ...rest, id: safeId(input.id ?? newId(createdAt), 'case id'), createdAt };
  await kvs.set(caseKey(c.id), c);
  return c;
}
export const getCase = (kvs: KvsLike, id: string) => kvs.get<Case>(caseKey(id));

/** For resolvers and tools: undefined if missing, throws CaseBeingDeleted if half-deleted. Raw getCase is for internal/retention use. */
export async function getActiveCase(kvs: KvsLike, id: string): Promise<Case | undefined> {
  const c = await getCase(kvs, id);
  if (c?.deleting) throw new CaseBeingDeleted();
  return c;
}

export async function updateCase(kvs: KvsLike, id: string, rawPatch: Partial<Omit<Case, 'id' | 'createdAt'>>): Promise<Case> {
  const cur = await getCase(kvs, id);
  if (!cur) throw new Error(`case not found: ${id}`);
  if (cur.deleting) throw new CaseBeingDeleted();
  // A closed case stays closed: a writer holding a stale copy (a pack build or search that began before the close) must not reopen it.
  if (cur.status === 'closed' && rawPatch.status !== undefined && rawPatch.status !== 'closed') throw new CaseClosed();
  const { deleting: _ignored, ...patch } = rawPatch; // only deleteCaseData may set the flag
  if (patch.subject) validateSubject(patch.subject);
  const next: Case = { ...cur, ...patch, id: cur.id, createdAt: cur.createdAt };
  await kvs.set(caseKey(id), next);
  return next;
}
/** Retention use: includes half-deleted cases so their deletion can be finished. */
export async function listCasesIncludingDeleting(kvs: KvsLike): Promise<Case[]> {
  return (await kvs.listByPrefix<Case>('case:')).map((r) => r.value);
}
export async function listCases(kvs: KvsLike): Promise<Case[]> {
  return (await listCasesIncludingDeleting(kvs)).filter((c) => !c.deleting);
}

/**
 * Removes the keys of a case, resumably. The case record is flagged `deleting` first and deleted LAST,
 * so a failure or a deadline part-way leaves a findable record and the next call carries on (it never
 * restarts from scratch: every key already deleted is simply gone from the listings).
 * Each item's content index entry (idx:<contentId>:<caseId>, not under a case prefix) is deleted just
 * before the item itself, so progress is durable key by key. `expired` is checked between keys: when it
 * returns true the call stops with `done: false` and the flag stays set.
 */
export async function deleteCaseData(kvs: KvsLike, caseId: string, opts: { expired?: () => boolean } = {}): Promise<{ done: boolean; removed: number }> {
  const expired = opts.expired ?? (() => false);
  let removed = 0;
  const cur = await getCase(kvs, caseId);
  if (cur && !cur.deleting) await kvs.set(caseKey(caseId), { ...cur, deleting: true });
  for (const r of await kvs.listByPrefix<{ contentId?: string }>(`item:${safeId(caseId, 'case id')}:`)) {
    if (expired()) return { done: false, removed };
    const contentId = r.value?.contentId ?? r.key.slice(r.key.lastIndexOf(':') + 1);
    await kvs.delete(idxKey(contentId, caseId));
    await kvs.delete(r.key);
    removed += 2;
  }
  for (const p of casePrefixes(caseId)) {
    for (const r of await kvs.listByPrefix<unknown>(p)) {
      if (expired()) return { done: false, removed };
      await kvs.delete(r.key);
      removed++;
    }
  }
  await kvs.delete(caseKey(caseId));
  return { done: true, removed: removed + 1 };
}
