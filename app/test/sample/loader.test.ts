import { describe, it, expect } from 'vitest';
import { loadSample, sampleStatus, SAMPLE_PARENT_TITLE, LEGACY_SAMPLE_PARENT_TITLE, type SampleApi } from '../../src/sample/loader';
import { memoryKvs } from '../store/memoryKvs';
import { getCase } from '../../src/store/cases';
import type { AdfNode } from '../../src/engine/types';
import { choosePin } from '../../src/services/search';
import { computeDeadline } from '../../src/engine/deadline';

function fakeApi() {
  let n = 100;
  const pages: Array<{ id: string; spaceId: string; title: string; parentId?: string; adf: AdfNode }> = [];
  const comments: Array<{ pageId: string; adf: AdfNode }> = [];
  const indexed = new Set<string>();
  const api: SampleApi = {
    async getSpace(key) { return key === 'HR' ? { id: 'S1' } : undefined; },
    async findPage(spaceId, title) { return pages.find((p) => p.spaceId === spaceId && p.title === title)?.id; },
    async createPage(p) { const id = String(++n); pages.push({ id, ...p }); return { id }; },
    async createFooterComment(c) { comments.push(c); },
    async searchIds(cql) {
      expect(cql).toMatch(/^ancestor = \d+ AND type = page$/);
      return pages.filter((p) => indexed.has(p.id)).map((p) => p.id);
    },
  };
  return { api, pages, comments, indexed };
}
const NOW = new Date('2026-12-15T10:00:00Z');
const who = { accountId: 'acc-admin' };

async function loadDone(...a: Parameters<typeof loadSample>) {
  const r = await loadSample(...a);
  if (!r.done) throw new Error('expected the load to finish in one call');
  return r;
}

describe('loadSample', () => {
  it('reuses a parent page that has the old em-dash title instead of creating a second one', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    f.pages.push({ id: '5', spaceId: 'S1', title: LEGACY_SAMPLE_PARENT_TITLE, adf: { type: 'doc', content: [] } as unknown as AdfNode });
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect(r.parentPageId).toBe('5');
    expect(f.pages.filter((p) => p.title === SAMPLE_PARENT_TITLE)).toHaveLength(0);
    expect(f.pages.filter((p) => p.parentId === '5')).toHaveLength(14);
  });
  it('creates the parent, 14 children and the comments, and the case', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const parent = f.pages.find((p) => p.title === SAMPLE_PARENT_TITLE)!;
    expect(parent.title).toBe('Acme Robotics sample (Disclosure Desk)');
    expect(r.parentPageId).toBe(parent.id);
    const kids = f.pages.filter((p) => p.parentId === parent.id);
    expect(kids).toHaveLength(14);
    expect(f.pages).toHaveLength(15);
    expect(new Set(f.pages.map((p) => p.title)).size).toBe(15);
    expect(f.comments.length).toBeGreaterThanOrEqual(7);
    expect(f.comments.every((c) => kids.some((k) => k.id === c.pageId))).toBe(true);
    const c = (await getCase(kvs, r.caseId))!;
    expect(c.subject.fullNames).toEqual(['Jordan Rivers']);
    expect(c.subject.emails).toEqual(['jordan.rivers@example.com']);
    expect(c.subject.ids).toEqual(['E-10442']);
    expect(c.regime).toBe('UK');
    expect(c.receivedOn).toBe('2026-12-15');
    expect(c.ownerAccountId).toBe('acc-admin');
  });

  it('dates the request on the load day, so the pages it made are the request-date versions and are due a month later', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const c = (await getCase(kvs, r.caseId))!;
    expect(c.receivedOn).toBe(NOW.toISOString().slice(0, 10));
    // A page the loader made a moment ago is v1 on the request date, not "created after the request".
    expect(choosePin([{ number: 1, when: '2026-12-15T09:59:00Z' }], c.receivedOn)).toEqual({ pinnedVersion: 1, createdAfterRequest: false });
    // An edit the next day is a change since the request: v1 stays pinned.
    expect(choosePin([{ number: 1, when: '2026-12-15T09:59:00Z' }, { number: 2, when: '2026-12-16T08:00:00Z' }], c.receivedOn)).toEqual({ pinnedVersion: 1, createdAfterRequest: false });
    expect(computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended }).dueOn).toBe('2027-01-15');
  });

  it('pins by the case creation time on the load day: a same-day edit after loading is a change, not the request-date version', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const c = (await getCase(kvs, r.caseId))!;
    const created = Date.parse(c.createdAt);
    const before = new Date(created - 60_000).toISOString();
    const after = new Date(created + 60_000).toISOString();
    expect(after.slice(0, 10)).toBe(c.receivedOn);
    // An edit a minute after loading, before the search has pinned the page: v1 stays the request-date version.
    expect(choosePin([{ number: 1, when: before }, { number: 2, when: after }], c.receivedOn, c.createdAt)).toEqual({ pinnedVersion: 1, createdAfterRequest: false });
    // A page first made after the case was opened reads as created after the request.
    expect(choosePin([{ number: 1, when: after }], c.receivedOn, c.createdAt)).toEqual({ pinnedVersion: 1, createdAfterRequest: true });
    // A case created on a later day than its received date keeps the whole-day rule.
    expect(choosePin([{ number: 1, when: '2026-12-01T09:00:00Z' }, { number: 2, when: '2026-12-01T20:00:00Z' }], '2026-12-01', '2026-12-03T08:00:00.000Z')).toEqual({ pinnedVersion: 2, createdAfterRequest: false });
  });

  it('stores the subject without the fictional accountId (it does not exist on a real site)', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect((await getCase(kvs, r.caseId))!.subject.accountId).toBeUndefined();
    expect((await getCase(kvs, r.caseId))!.subject.matchMentionsByName).toBe(true);
  });

  it('on fresh settings the sample case redacts staff names (the default)', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect((await getCase(kvs, r.caseId))!.policy).toEqual({ discloseStaffNames: false });
  });

  it('makes a new case when the previous sample case is closed or being deleted', async () => {
    for (const patch of [{ status: 'closed' as const, closedOn: '2026-12-15' }, { deleting: true }]) {
      const f = fakeApi(); const kvs = memoryKvs();
      const a = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
      const old = (await getCase(kvs, a.caseId))!;
      await kvs.set(`case:${a.caseId}`, { ...old, ...patch });
      const b = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
      expect(b.caseId).not.toBe(a.caseId);
      const c = (await getCase(kvs, b.caseId))!;
      expect(c.status).not.toBe('closed');
      expect(c.deleting).toBeFalsy();
      expect(f.pages).toHaveLength(15);
      // and a second load reuses the new case
      expect((await loadDone('HR', who, { api: f.api, kvs, now: () => NOW })).caseId).toBe(b.caseId);
    }
  });

  it('is idempotent: loading again reuses the parent, pages, comments and case', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const a = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const nc = f.comments.length;
    const b = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect(b).toEqual(a);
    expect(f.pages).toHaveLength(15);
    expect(f.comments).toHaveLength(nc);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('case:'))).toHaveLength(1);
  });

  it('stops when the time budget runs out, then a second call finishes without duplicates', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    let t = 0; const clock = () => (t += 1000); // every clock read costs 1 s
    const deps = { api: f.api, kvs, now: () => NOW, budgetMs: 5000, clock };
    const a = await loadSample('HR', who, deps);
    expect(a.done).toBe(false);
    if (a.done) throw new Error('unreachable');
    expect(a.pagesTotal).toBe(14);
    expect(a.pagesDone).toBeGreaterThan(0);
    expect(a.pagesDone).toBeLessThan(14);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('case:'))).toHaveLength(0);
    let r: Awaited<ReturnType<typeof loadSample>> = a; let calls = 1;
    while (!r.done && calls++ < 20) r = await loadSample('HR', who, deps);
    expect(r.done).toBe(true);
    expect(f.pages).toHaveLength(15);
    expect(new Set(f.pages.map((p) => p.title)).size).toBe(15);
    const comments = f.comments.length;
    expect(new Set(f.comments.map((c) => JSON.stringify(c))).size).toBe(comments);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('case:'))).toHaveLength(1);
  });

  it('does not look up pages already recorded in the saved state', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    let t = 0; const clock = () => (t += 1000);
    const deps = { api: f.api, kvs, now: () => NOW, budgetMs: 5000, clock };
    await loadSample('HR', who, deps);
    const done = Object.keys((await kvs.get<{ pageIds: Record<string, string> }>('sample:state:HR'))!.pageIds).length;
    const real = f.api.findPage; let lookups = 0;
    f.api.findPage = async (s, title) => { lookups++; return real(s, title); };
    await loadSample('HR', who, deps);
    expect(lookups).toBeLessThanOrEqual(14 - done);
  });

  it('a second call while the lease is held writes nothing; an expired lease is taken over', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    let t = 1_000_000; const clock = () => t;
    const deps = { api: f.api, kvs, now: () => NOW, clock };
    await kvs.set('sample:lock:HR', { owner: 'other', expires: t + 30_000 });
    const r = await loadSample('HR', who, deps);
    expect(r).toMatchObject({ done: false, busy: true });
    expect(f.pages).toHaveLength(0);
    expect(kvs.data.has('sample:state:HR')).toBe(false);
    t += 61_000; // lease expired
    const r2 = await loadSample('HR', who, deps);
    expect(r2.done).toBe(true);
    expect(f.pages).toHaveLength(15);
    expect(kvs.data.has('sample:lock:HR')).toBe(false);
  });

  it('resumes after a partial failure without duplicating pages', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const real = f.api.createPage; let calls = 0;
    f.api.createPage = async (p) => { if (++calls === 6) throw new Error('boom'); return real(p); };
    await expect(loadDone('HR', who, { api: f.api, kvs, now: () => NOW })).rejects.toThrow('boom');
    f.api.createPage = real;
    await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect(f.pages).toHaveLength(15);
    expect(new Set(f.pages.map((p) => p.title)).size).toBe(15);
  });

  it('refuses an unknown space', async () => {
    const f = fakeApi();
    await expect(loadDone('NOPE', who, { api: f.api, kvs: memoryKvs(), now: () => NOW })).rejects.toThrow(/space/i);
  });
});

describe('loading into two spaces', () => {
  it('A -> B -> A creates one case and no duplicate comments in A', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const real = f.api.getSpace;
    f.api.getSpace = async (k) => (k === 'HR' || k === 'IT' ? { id: 'S-' + k } : real(k));
    const a = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const nA = f.comments.length;
    const b = await loadDone('IT', who, { api: f.api, kvs, now: () => NOW });
    const a2 = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    expect(b.caseId).toBe(a.caseId);
    expect(a2).toEqual(a);
    expect(f.comments.length).toBe(nA * 2);
    expect(f.pages).toHaveLength(30);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('case:'))).toHaveLength(1);
  });
});

describe('sampleStatus', () => {
  it('counts created pages the CQL search returns; ready when all are indexed', async () => {
    const f = fakeApi(); const kvs = memoryKvs();
    const r = await loadDone('HR', who, { api: f.api, kvs, now: () => NOW });
    const kids = f.pages.filter((p) => p.parentId);
    for (const k of kids.slice(0, 5)) f.indexed.add(k.id);
    expect(await sampleStatus(r.caseId, { api: f.api, kvs })).toEqual({ indexed: 5, total: 14, ready: false });
    for (const k of kids) f.indexed.add(k.id);
    f.indexed.add('999'); // unrelated hits are not counted
    expect(await sampleStatus(r.caseId, { api: f.api, kvs })).toEqual({ indexed: 14, total: 14, ready: true });
  });
  it('is not ready when no sample was loaded', async () => {
    const f = fakeApi();
    expect(await sampleStatus('nope', { api: f.api, kvs: memoryKvs() })).toEqual({ indexed: 0, total: 0, ready: false });
  });
});
