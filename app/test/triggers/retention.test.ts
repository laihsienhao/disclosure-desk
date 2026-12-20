import { describe, it, expect } from 'vitest';
import { runRetention, retentionDue, type RetentionDeps } from '../../src/triggers/retention';
import { ConfluenceError, type ConfluenceApi } from '../../src/confluenceApi';
import { createCase, getCase, updateCase } from '../../src/store/cases';
import { upsertItem, getItem } from '../../src/store/items';
import { addHoldEvent, listHoldEvents } from '../../src/store/holdEvents';
import { saveSnapshot } from '../../src/store/snapshots';
import { addAudit, listAudit } from '../../src/store/audit';
import { markPackStale } from '../../src/store/stale';
import { saveKnownPeople } from '../../src/store/people';
import { saveSettings, getSettings } from '../../src/store/settings';
import type { CaseStatus, Item } from '../../src/store/types';
import { memoryKvs } from '../store/memoryKvs';

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const caseBase = { ownerAccountId: 'acc-owner', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: [], ids: [], firstName: 'Jordan' }, regime: 'UK' as const, receivedOn: '2026-10-01', pauses: [], extended: false, policy: { discloseStaffNames: true } };
const item = (caseId: string, over: Partial<Item> = {}): Item => ({ caseId, contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...over });

interface Fake { current: number; status?: string; gone?: boolean }
function fakeApi(contents: Record<string, Fake>) {
  const calls: string[] = [];
  const api: ConfluenceApi = {
    async search() { throw new Error('x'); }, async versionsAt() { throw new Error('x'); }, async canRead() { throw new Error('x'); },
    async listSpacesAsUser() { throw new Error('x'); }, async listSpacesAsApp() { throw new Error('x'); },
    async getBody(ref, version) {
      calls.push(`${ref.contentId}@${version ?? 'cur'}`);
      const c = contents[ref.contentId];
      if (!c || c.gone) throw new ConfluenceError(404, 'HTTP 404');
      const v = version ?? c.current;
      return { adf: doc(`v${v}`) as never, version: v, ...(version === undefined && c.status ? { status: c.status } : {}) };
    },
  };
  return { api, calls };
}

async function setup(contents: Record<string, Fake> = { '100': { current: 2 } }) {
  const kvs = memoryKvs();
  const { api, calls } = fakeApi(contents);
  let t = 0;
  const deps: RetentionDeps = { kvs, api, now: () => '2026-12-02T03:00:00.000Z', clock: () => t };
  return { kvs, api, calls, deps, tick: (ms: number) => { t = ms; } };
}
/** Keys that belong to a case: exact `<family>:<id>:` / `idx:<cid>:<id>` shapes, never the random log keys. */
const owned = (kvs: ReturnType<typeof memoryKvs>, id: string) => [...kvs.data.keys()].filter((k) => !k.startsWith('retlog:') && (k === `case:${id}` || k.split(':').slice(1).includes(id)));
const mk = async (kvs: ReturnType<typeof memoryKvs>, id: string, status: CaseStatus, closedOn?: string) => {
  await createCase(kvs, { ...caseBase, id, status, ...(closedOn ? { closedOn } : {}) });
  await upsertItem(kvs, item(id));
};

describe('retentionDue', () => {
  it('is inclusive of closedOn + retentionDays', () => {
    expect(retentionDue('2026-11-01', 30, '2026-12-01')).toBe(false);
    expect(retentionDue('2026-11-01', 30, '2026-12-02')).toBe(true);
    expect(retentionDue('2026-11-01', 30, '2027-01-01')).toBe(true);
  });
  it('never due without a valid closedOn', () => {
    expect(retentionDue(undefined, 30, '2030-01-01')).toBe(false);
    expect(retentionDue('garbage', 30, '2030-01-01')).toBe(false);
  });
});

describe('runRetention: deletion', () => {
  it('deletes a case closed on 2026-11-01 (30 days) on 2026-12-02, snapshots included; keeps it on 2026-12-01', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await saveSnapshot(kvs, 'c1', '100', doc('x') as never, 2);
    expect((await runRetention('2026-12-01', deps)).deleted).toEqual([]);
    expect(await getCase(kvs, 'c1')).toBeDefined();
    expect((await runRetention('2026-12-02', deps)).deleted).toEqual(['c1']);
    expect(await getCase(kvs, 'c1')).toBeUndefined();
    expect(owned(kvs, 'c1')).toEqual([]);
  });
  it('uses the retentionDays setting', async () => {
    const { kvs, deps } = await setup();
    await saveSettings(kvs, { ...(await getSettings(kvs)), retentionDays: 7 });
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await mk(kvs, 'c2', 'closed', '2026-11-26');
    expect((await runRetention('2026-12-02', deps)).deleted).toEqual(['c1']);
    expect(await getCase(kvs, 'c2')).toBeDefined();
  });
  it('never deletes open cases, however old, nor a closed case without closedOn', async () => {
    const { kvs, deps } = await setup();
    for (const s of ['open', 'searching', 'reviewing', 'pack-built'] as CaseStatus[]) await mk(kvs, `c-${s}`, s, '2020-01-01');
    await mk(kvs, 'c-nodate', 'closed');
    const r = await runRetention('2030-01-01', deps);
    expect(r.deleted).toEqual([]);
    expect((await Promise.all(['c-open', 'c-searching', 'c-reviewing', 'c-pack-built', 'c-nodate'].map((i) => getCase(kvs, i)))).every(Boolean)).toBe(true);
  });
  it('does not touch the pack page (no Confluence write or delete is possible)', async () => {
    const { kvs, deps, calls } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await updateCase(kvs, 'c1', { packPageId: '999' });
    await runRetention('2026-12-02', deps);
    expect(calls).toEqual([]); // no Confluence call at all for a deleted case
    expect(Object.keys(deps.api).sort()).not.toContain('deletePage');
  });
  it('resumes a case already marked deleting, even if it is not closed', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'reviewing');
    const cur = (await getCase(kvs, 'c1'))!;
    await kvs.set('case:c1', { ...cur, deleting: true });
    expect((await runRetention('2026-12-02', deps)).deleted).toEqual(['c1']);
    expect(owned(kvs, 'c1')).toEqual([]);
  });
  it('clears sample:latest only when it points at a deleted case', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await kvs.set('sample:latest', { caseId: 'c1', spaceKey: 'S' });
    await runRetention('2026-12-02', deps);
    expect(await kvs.get('sample:latest')).toBeUndefined();
    await mk(kvs, 'c2', 'open');
    await kvs.set('sample:latest', { caseId: 'c2', spaceKey: 'S' });
    await runRetention('2026-12-02', deps);
    expect(await kvs.get('sample:latest')).toEqual({ caseId: 'c2', spaceKey: 'S' });
  });
  it('covers every key family a case owns (and the content index), and leaves other cases alone', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await mk(kvs, 'c2', 'open');
    for (const id of ['c1', 'c2']) {
      await saveSnapshot(kvs, id, '100', doc('x') as never, 2);
            await addHoldEvent(kvs, { caseId: id, contentId: '100', fromVersion: 2, at: '2026-11-02T00:00:00.000Z', kind: 'edited', snapshotted: true });
      await addAudit(kvs, { caseId: id, at: '2026-11-02T00:00:00.000Z', who: 'u', what: 'x' });
      await markPackStale(kvs, id, '2026-11-02T00:00:00.000Z');
      await saveKnownPeople(kvs, id, ['Pat Doe']);
      await kvs.set(`run:${id}:r1`, { caseId: id, id: 'r1' });
      await kvs.set(`prop:${id}:p1`, { caseId: id, id: 'p1' });
      await kvs.set(`srch:${id}:r1`, { caseId: id });
      await kvs.set(`srch:${id}:r1:c0`, []);
      await kvs.set(`spans:${id}:200:0`, []);
      await kvs.set(`packrun:${id}:cur`, { runId: 'x' });
    }
    const keys = (id: string) => owned(kvs, id);
    const families = new Set(keys('c1').map((k) => k.split(':')[0]));
    for (const f of ['case', 'item', 'idx', 'run', 'hold', 'prop', 'audit', 'snap', 'snapmeta', 'srch', 'spans', 'stale', 'people', 'packrun']) expect(families, f).toContain(f);
    const before2 = keys('c2').length;
    await runRetention('2026-12-02', deps);
    expect(keys('c1')).toEqual([]);
    expect(keys('c2')).toHaveLength(before2);
  });
  it('audits the deletion with the case id and a count, without personal data', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await runRetention('2026-12-02', deps);
    const log = [...kvs.data.entries()].filter(([k]) => k.startsWith('retlog:')).map(([, v]) => v as Record<string, unknown>);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ what: 'retention-deleted', caseId: 'c1', at: '2026-12-02T03:00:00.000Z' });
    expect(typeof log[0]!.keys).toBe('number');
    expect(JSON.stringify(log)).not.toMatch(/Jordan|Rivers/);
  });
  it('a failure on one case does not stop the others and never throws', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'closed', '2026-11-01');
    await mk(kvs, 'c2', 'closed', '2026-11-01');
    const flaky = { ...kvs, delete: async (k: string) => { if (k === 'item:c1:100') throw new Error('boom'); return kvs.delete(k); } };
    const r = await runRetention('2026-12-02', { ...deps, kvs: flaky });
    expect(r.deleted).toEqual(['c2']);
    expect(r.errors).toBe(1);
    expect(await getCase(kvs, 'c1')).toBeDefined(); // flagged deleting; the next run finishes it
    expect((await getCase(kvs, 'c1'))!.deleting).toBe(true);
    expect((await runRetention('2026-12-03', deps)).deleted).toEqual(['c1']);
  });
});

describe('runRetention: asApp drift check', () => {
  it('records a trashed event for an open case, idempotently; no events for closed cases', async () => {
    const { kvs, deps } = await setup({ '100': { current: 2, status: 'trashed' } });
    await mk(kvs, 'c1', 'reviewing');
    await mk(kvs, 'c2', 'closed', '2026-12-01');
    const r1 = await runRetention('2026-12-02', deps);
    const ev = await listHoldEvents(kvs, 'c1');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'detected-on-load', gone: 'trashed', snapshotted: true });
    expect(r1.drift.events).toBe(1);
    expect(await listHoldEvents(kvs, 'c2')).toHaveLength(0);
    const r2 = await runRetention('2026-12-03', deps);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
    expect(r2.drift.events).toBe(0);
    // audited with counts only
    const a = (await listAudit(kvs, 'c1')).filter((x) => x.what === 'drift-check');
    expect(a).toHaveLength(1);
    expect(a[0]!.who).toBe('system');
    expect(JSON.stringify(a)).not.toMatch(/Jordan|Rivers/);
  });
  it('a 404 as app records no hold event and no unavailable mark, only a count', async () => {
    const { kvs, deps } = await setup({ '100': { current: 2, gone: true } });
    await mk(kvs, 'c1', 'open');
    const r = await runRetention('2026-12-02', deps);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(0);
    expect((await getItem(kvs, 'c1', '100'))!.unavailable).toBeUndefined();
    expect(r.drift.unreadable).toBe(1);
    const log = [...kvs.data.entries()].filter(([k]) => k.startsWith('retlog:')).map(([, v]) => v);
    expect(log).toContainEqual(expect.objectContaining({ what: 'drift-not-checkable-by-app', items: 1 }));
  });
  it('records an edit once', async () => {
    const { kvs, deps } = await setup({ '100': { current: 4 } });
    await mk(kvs, 'c1', 'open');
    await runRetention('2026-12-02', deps);
    await runRetention('2026-12-03', deps);
    const ev = await listHoldEvents(kvs, 'c1');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'detected-on-load', toVersion: 4 });
  });
  it('stops at the time budget and carries on from the same place on the next run', async () => {
    const contents: Record<string, Fake> = {};
    const { kvs, deps, tick, calls } = await setup(contents);
    for (const [i, id] of ['c1', 'c2', 'c3'].entries()) {
      await createCase(kvs, { ...caseBase, id, status: 'open' });
      await upsertItem(kvs, item(id, { contentId: String(100 + i) }));
      contents[String(100 + i)] = { current: 9 }; // moved: each case yields one event
    }
    // budget exhausted after the first case's page
    let now = 0;
    const clock = () => { now += 20_000; return now; };
    tick(0);
    const r1 = await runRetention('2026-12-02', { ...deps, clock, budgetMs: 25_000 });
    expect(r1.drift.casesChecked).toBeLessThan(3);
    expect(r1.drift.complete).toBe(false);
    const n1 = (await Promise.all(['c1', 'c2', 'c3'].map((c) => listHoldEvents(kvs, c)))).flat().length;
    expect(n1).toBeGreaterThan(0);
    expect(n1).toBeLessThan(3);
    // later runs finish it, with no duplicates
    for (let i = 0; i < 5; i++) await runRetention(`2026-12-0${3 + i}`, { ...deps, clock, budgetMs: 25_000 });
    const all = (await Promise.all(['c1', 'c2', 'c3'].map((c) => listHoldEvents(kvs, c)))).flat();
    expect(all).toHaveLength(3);
    expect(calls.length).toBeGreaterThan(0);
  });
  it('never throws when the Confluence API or the store fails', async () => {
    const { kvs, deps } = await setup();
    await mk(kvs, 'c1', 'open');
    const broken: ConfluenceApi = { ...deps.api, getBody: async () => { throw new Error('network'); } };
    await expect(runRetention('2026-12-02', { ...deps, api: broken })).resolves.toBeDefined();
    const badKvs = { ...kvs, listByPrefix: async () => { throw new Error('kvs down'); } };
    const r = await runRetention('2026-12-02', { ...deps, kvs: badKvs });
    expect(r.errors).toBeGreaterThan(0);
  });
});

describe('runRetention: bounded deletion and one shared budget', () => {
  it('a large case is deleted over several runs, resuming where it stopped', async () => {
    const { kvs, deps } = await setup({});
    await createCase(kvs, { ...caseBase, id: 'big', status: 'closed', closedOn: '2026-11-01' });
    for (let i = 0; i < 60; i++) await upsertItem(kvs, item('big', { contentId: String(1000 + i) }));
    const total = [...kvs.data.keys()].length;
    // each clock read costs 1 ms; a run may spend 40 ms
    let t = 0;
    const clock = () => t++;
    let runs = 0;
    let prev = total;
    for (; runs < 100; runs++) {
      t = 0;
      const r = await runRetention('2026-12-02', { ...deps, clock, deleteBudgetMs: 15, budgetMs: 30 });
      const left = owned(kvs, 'big').length;
      if (r.deleted.length) break;
      expect(left).toBeLessThan(prev); // forward progress every run
      expect((await getCase(kvs, 'big'))!.deleting).toBe(true);
      prev = left;
    }
    expect(runs).toBeGreaterThan(2);
    expect(owned(kvs, 'big')).toEqual([]);
  });
  it('saves drift progress after every page, not only when the budget runs out', async () => {
    const contents: Record<string, Fake> = {};
    const { kvs, deps } = await setup(contents);
    await createCase(kvs, { ...caseBase, id: 'c1', status: 'open' });
    for (let i = 0; i < 25; i++) { await upsertItem(kvs, item('c1', { contentId: String(100 + i) })); contents[String(100 + i)] = { current: 2 }; }
    const seen: unknown[] = [];
    const spy = { ...kvs, set: async (k: string, v: unknown) => { if (k === 'retention:drift') seen.push(v); return kvs.set(k, v); } };
    await runRetention('2026-12-02', { ...deps, kvs: spy });
    expect(seen).toEqual([{ caseId: 'c1', cursor: '109' }, { caseId: 'c1', cursor: '119' }, { caseId: 'c1', after: true }]);
  });
  it('deletion cannot use up the drift share of the budget', async () => {
    const { kvs, deps } = await setup({ '100': { current: 5 } });
    await mk(kvs, 'open1', 'open');
    await createCase(kvs, { ...caseBase, id: 'old', status: 'closed', closedOn: '2026-11-01' });
    for (let i = 0; i < 30; i++) await upsertItem(kvs, item('old', { contentId: String(2000 + i) }));
    let t = 0;
    const r = await runRetention('2026-12-02', { ...deps, clock: () => t++, deleteBudgetMs: 10, budgetMs: 100 });
    expect(r.postponed).toEqual(['old']);
    expect(r.drift.casesChecked).toBe(1);
  });
});
