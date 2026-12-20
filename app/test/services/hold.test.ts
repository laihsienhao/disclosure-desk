import { describe, it, expect } from 'vitest';
import { isGoneEvent, onContentEvent, checkDrift, checkDriftPage, parseContentEvent, type HoldDeps, type ContentEvent } from '../../src/services/hold';
import { ConfluenceError, ShapeError, type ConfluenceApi, type ContentRef } from '../../src/confluenceApi';
import type { AdfNode } from '../../src/engine/types';
import { createCase, deleteCaseData, getCase } from '../../src/store/cases';
import { getItem, saveItem, upsertItem } from '../../src/store/items';
import { listHoldEvents } from '../../src/store/holdEvents';
import { loadSnapshot, loadSnapshotKeys, saveSnapshot } from '../../src/store/snapshots';
import { isPackStale } from '../../src/store/stale';
import type { CaseStatus, Item } from '../../src/store/types';
import { memoryKvs } from '../store/memoryKvs';

// ---------- helpers ----------
const doc = (text: string): AdfNode => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const NOW = '2026-12-20T12:00:00.000Z';

interface FakeContent {
  /** Current version. */
  current: number;
  /** Status reported with the current version (e.g. 'trashed'). */
  status?: string;
  /** Every version returns 404 (purged page, hard-deleted comment). */
  gone?: boolean;
  /** Only these versions return 404. */
  missingVersions?: number[];
  /** Body text per version (default "text v<n>"). */
  body?: (v: number) => AdfNode;
  /** getBody throws this (any version). */
  error?: Error;
}

function fakeApi(contents: Record<string, FakeContent>) {
  const calls: { ref: ContentRef; version?: number }[] = [];
  const api: ConfluenceApi = {
    async search() { throw new Error('search not expected'); },
    async versionsAt() { throw new Error('versionsAt not expected'); },
    async canRead() { throw new Error('canRead not expected'); },
    async listSpacesAsUser() { throw new Error('not expected'); },
    async listSpacesAsApp() { throw new Error('not expected'); },
    async getBody(ref, version) {
      calls.push({ ref, version });
      const c = contents[ref.contentId];
      if (!c || c.gone) throw new ConfluenceError(404, 'Confluence returned HTTP 404');
      if (c.error) throw c.error;
      const v = version ?? c.current;
      if (v > c.current || c.missingVersions?.includes(v)) throw new ConfluenceError(404, 'Confluence returned HTTP 404');
      return { adf: c.body ? c.body(v) : doc(`text v${v}`), version: v, ...(version === undefined && c.status ? { status: c.status } : {}) };
    },
  };
  return { api, calls };
}

const caseBase = { ownerAccountId: 'acc-owner', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: [], ids: [], firstName: 'Jordan' }, regime: 'UK' as const, receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: true } };
const item = (over: Partial<Item> = {}): Item => ({ caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...over });

async function setup(opts: { status?: CaseStatus; contents?: Record<string, FakeContent>; items?: Partial<Item>[]; caseId?: string } = {}) {
  const kvs = memoryKvs();
  const caseId = opts.caseId ?? 'c1';
  await createCase(kvs, { ...caseBase, id: caseId, status: opts.status ?? 'reviewing' });
  for (const i of opts.items ?? [{}]) await upsertItem(kvs, item({ caseId, ...i }));
  const { api, calls } = fakeApi(opts.contents ?? { '100': { current: 2 } });
  const deps: HoldDeps = { kvs, api, now: () => NOW };
  return { kvs, api, calls, deps, caseId };
}

const edited = (v: number, over: Partial<ContentEvent> = {}): ContentEvent => ({ contentId: '100', kind: 'edited', newVersion: v, actorAccountId: 'acc-editor', at: `2026-12-15T10:00:0${v}.000Z`, ...over });

// ---------- trigger: edits ----------
describe('onContentEvent: edit', () => {
  it('records a hold event and snapshots the pinned ADF', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 3 } } });
    await onContentEvent(edited(3), deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ caseId: 'c1', contentId: '100', kind: 'edited', fromVersion: 2, toVersion: 3, actorAccountId: 'acc-editor', at: '2026-12-15T10:00:03.000Z', snapshotted: true });
    expect(calls.map((c) => c.version)).toEqual([2]); // the PINNED version, not the new one
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.snapshotKeys).toEqual(['snap:c1:100:0']);
    expect(await loadSnapshot(kvs, it2!.snapshotKeys!)).toEqual(doc('text v2'));
    expect(it2?.unavailable).toBeUndefined();
  });

  it('splits a large snapshot into chunks of at most 200,000 characters', async () => {
    const big = (v: number) => doc(`v${v} ` + 'x'.repeat(450_000));
    const { kvs, deps } = await setup({ contents: { '100': { current: 3, body: big } } });
    await onContentEvent(edited(3), deps);
    const keys = (await getItem(kvs, 'c1', '100'))!.snapshotKeys!;
    expect(keys.length).toBeGreaterThan(2);
    for (const k of keys) expect((kvs.data.get(k) as string).length).toBeLessThanOrEqual(200_000);
    expect(await loadSnapshot(kvs, keys)).toEqual(big(2));
  });

  it('marks the pack stale through the stale key (a pack built before the event), never by rewriting the case', async () => {
    const a = await setup({ status: 'pack-built', contents: { '100': { current: 3 } } });
    const before = await getCase(a.kvs, 'c1');
    await onContentEvent(edited(3), a.deps);
    expect(await isPackStale(a.kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true); // built before NOW
    expect(await isPackStale(a.kvs, 'c1', '2026-12-21T00:00:00.000Z')).toBe(false); // rebuilt after
    expect(await getCase(a.kvs, 'c1')).toEqual(before);
    expect([...a.kvs.data.entries()].filter(([k]) => k.startsWith('stale:c1:')).map(([, v]) => v)).toEqual([NOW]);
  });

  it('marking stale cannot undo a concurrent case write (no read-modify-write of the case)', async () => {
    const { kvs, api } = await setup({ status: 'pack-built', contents: { '100': { current: 3 } } });
    // A concurrent writer closes the case right after any hold-side read of the case record:
    // a whole-record read-modify-write of the case would then write the stale status back.
    let reads = 0;
    const racy = { ...kvs, get: async <T,>(k: string): Promise<T | undefined> => {
      const v = await kvs.get<T>(k);
      if (k === 'case:c1' && ++reads >= 2) await kvs.set('case:c1', { ...(v as object), status: 'closed' });
      return v;
    } };
    await onContentEvent(edited(3), { kvs: racy, api, now: () => NOW });
    if (reads < 2) await kvs.set('case:c1', { ...(await kvs.get<object>('case:c1')), status: 'closed' }); // new code: no second read
    expect((await getCase(kvs, 'c1'))?.status).toBe('closed');
  });

  it('ignores an edit at or below the pinned version (a pre-request edit delivered late)', async () => {
    const { kvs, deps, calls } = await setup({ items: [{ pinnedVersion: 3 }], contents: { '100': { current: 3 } } });
    await onContentEvent(edited(3), deps);
    await onContentEvent(edited(2), deps);
    expect(await listHoldEvents(kvs, 'c1')).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('onContentEvent: no effect', () => {
  it('does nothing for a closed case', async () => {
    const { kvs, deps, calls } = await setup({ status: 'closed', contents: { '100': { current: 3 } } });
    const before = new Map(kvs.data);
    await onContentEvent(edited(3), deps);
    expect(calls).toEqual([]);
    expect(kvs.data).toEqual(before);
  });

  it('does nothing for content that is in no open case', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 3 }, '999': { current: 5 } } });
    const before = new Map(kvs.data);
    await onContentEvent(edited(5, { contentId: '999' }), deps);
    await onContentEvent({ contentId: '999', kind: 'deleted' }, deps);
    expect(calls).toEqual([]);
    expect(kvs.data).toEqual(before);
  });

  it('does nothing for a case that is being deleted', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 3 } } });
    const flaky = { ...kvs, delete: async () => { throw new Error('timeout'); } };
    await expect(deleteCaseData(flaky, 'c1')).rejects.toThrow();
    expect((await getCase(kvs, 'c1'))?.deleting).toBe(true);
    const before = new Map(kvs.data);
    await onContentEvent(edited(3), deps);
    expect(calls).toEqual([]);
    expect(kvs.data).toEqual(before);
  });

  it('a stale index entry whose case is gone is skipped (and tidied), without throwing', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 3 } } });
    await kvs.delete('case:c1');
    await onContentEvent(edited(3), deps);
    expect(calls).toEqual([]);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('idx:'))).toEqual([]);
  });

  it('only open cases among several get the event', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...caseBase, id: 'open1', status: 'reviewing' });
    await createCase(kvs, { ...caseBase, id: 'shut', status: 'closed' });
    await createCase(kvs, { ...caseBase, id: 'open2', status: 'pack-built' });
    for (const caseId of ['open1', 'shut', 'open2']) await upsertItem(kvs, item({ caseId }));
    const { api } = fakeApi({ '100': { current: 3 } });
    await onContentEvent(edited(3), { kvs, api, now: () => NOW });
    expect(await listHoldEvents(kvs, 'open1')).toHaveLength(1);
    expect(await listHoldEvents(kvs, 'open2')).toHaveLength(1);
    expect(await listHoldEvents(kvs, 'shut')).toHaveLength(0);
    expect((await getItem(kvs, 'shut', '100'))?.snapshotKeys).toBeUndefined();
  });
});

describe('onContentEvent: idempotence and ordering', () => {
  it('a duplicate event creates one hold event and one snapshot', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 3 } } });
    await onContentEvent(edited(3), deps);
    await onContentEvent(edited(3), deps);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('later edits record events but do not snapshot again', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 5 } } });
    for (const v of [3, 4, 5]) await onContentEvent(edited(v), deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs.map((e) => [e.fromVersion, e.toVersion])).toEqual([[2, 3], [3, 4], [4, 5]]);
    expect(calls.map((c) => c.version)).toEqual([2]);
    expect(await loadSnapshot(kvs, (await getItem(kvs, 'c1', '100'))!.snapshotKeys!)).toEqual(doc('text v2'));
  });

  it('out-of-order delivery (v4 before v3): both recorded, pinned text kept, no from > to', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 4 } } });
    await onContentEvent(edited(4), deps);
    await onContentEvent(edited(3), deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs.map((e) => e.toVersion).sort()).toEqual([3, 4]);
    for (const e of evs) expect(e.fromVersion).toBeLessThan(e.toVersion!);
    for (const e of evs) expect(e.fromVersion).toBeGreaterThanOrEqual(2);
    expect(calls.map((c) => c.version)).toEqual([2]);
    expect(await loadSnapshot(kvs, (await getItem(kvs, 'c1', '100'))!.snapshotKeys!)).toEqual(doc('text v2'));
    // The safety net then finds nothing new.
    expect(await checkDrift('c1', deps)).toEqual([]);
  });
});

// ---------- trigger: trash and delete ----------
describe('onContentEvent: trash and delete', () => {
  it('trash records a trashed event and snapshots the still-fetchable pinned version', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 4, status: 'trashed' } } });
    await onContentEvent({ contentId: '100', kind: 'trashed', newVersion: 4, actorAccountId: 'acc-x', at: '2026-12-15T11:00:00.000Z' }, deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'trashed', fromVersion: 2, toVersion: 4, actorAccountId: 'acc-x', snapshotted: true });
    expect(calls.map((c) => c.version)).toEqual([2]);
    expect(await loadSnapshot(kvs, (await getItem(kvs, 'c1', '100'))!.snapshotKeys!)).toEqual(doc('text v2'));
  });

  it('comment delete with an eager pin-time snapshot: event recorded, snapshot kept, no fetch', async () => {
    const kvs0 = await setup({ items: [{ type: 'comment', location: 'footer', parentId: '50', pinnedVersion: 1 }], contents: { '100': { current: 2, gone: true } } });
    const { kvs, deps, calls } = kvs0;
    const keys = await saveSnapshot(kvs, 'c1', '100', doc('comment v1'));
    await saveItem(kvs, { ...(await getItem(kvs, 'c1', '100'))!, snapshotKeys: keys });
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 2, actorAccountId: 'acc-x' }, deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'deleted', fromVersion: 1, snapshotted: true });
    expect(calls).toEqual([]);
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.unavailable).toBeUndefined();
    expect(await loadSnapshot(kvs, it2!.snapshotKeys!)).toEqual(doc('comment v1'));
  });

  it('page purge with no snapshot: event recorded, item marked unavailable "deleted", no throw', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 3, gone: true } } });
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 3 }, deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'deleted', snapshotted: false });
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.unavailable).toBe('deleted');
    expect(it2?.snapshotKeys).toBeUndefined();
  });

  it('trash then purge keeps the snapshot taken at trash time', async () => {
    const contents: Record<string, FakeContent> = { '100': { current: 3, status: 'trashed' } };
    const { kvs, deps } = await setup({ contents });
    await onContentEvent({ contentId: '100', kind: 'trashed', newVersion: 3, at: '2026-12-15T11:00:00.000Z' }, deps);
    contents['100'] = { current: 3, gone: true };
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 3, at: '2026-12-15T11:05:00.000Z' }, deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs.map((e) => [e.kind, e.snapshotted])).toEqual([['trashed', true], ['deleted', true]]);
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.unavailable).toBeUndefined();
    expect(await loadSnapshot(kvs, it2!.snapshotKeys!)).toEqual(doc('text v2'));
  });
});

// ---------- safety net ----------
describe('checkDrift', () => {
  it('catches a missed edit: detected-on-load event + snapshot; a second run adds nothing', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 4 } } });
    const evs = await checkDrift('c1', deps);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'detected-on-load', contentId: '100', fromVersion: 2, toVersion: 4, at: NOW, snapshotted: true });
    expect(evs[0]?.actorAccountId).toBeUndefined();
    expect(await listHoldEvents(kvs, 'c1')).toEqual(evs);
    expect(await loadSnapshot(kvs, (await getItem(kvs, 'c1', '100'))!.snapshotKeys!)).toEqual(doc('text v2'));
    expect(calls.filter((c) => c.version === 2)).toHaveLength(1);
    expect(await checkDrift('c1', deps)).toEqual([]);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
  });

  it('records a new event when the content moved beyond the last seen version', async () => {
    const contents: Record<string, FakeContent> = { '100': { current: 3 } };
    const { kvs, deps } = await setup({ contents });
    await onContentEvent(edited(3), deps);
    contents['100'] = { current: 5 };
    const evs = await checkDrift('c1', deps);
    expect(evs.map((e) => [e.kind, e.fromVersion, e.toVersion])).toEqual([['detected-on-load', 3, 5]]);
  });

  it('does nothing for an unchanged item (pointer only, no copy)', async () => {
    const { kvs, deps, calls } = await setup({ contents: { '100': { current: 2 } } });
    expect(await checkDrift('c1', deps)).toEqual([]);
    expect(calls.map((c) => c.version)).toEqual([undefined]);
    expect((await getItem(kvs, 'c1', '100'))?.snapshotKeys).toBeUndefined();
    expect([...kvs.data.keys()].some((k) => k.startsWith('snap:'))).toBe(false);
  });

  it('pinned version cannot be fetched (app reader): item.unavailable set, event recorded, no throw', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 5, missingVersions: [2] } } });
    const evs = await checkDrift('c1', deps, { reader: 'app' });
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'detected-on-load', toVersion: 5, snapshotted: false });
    expect((await getItem(kvs, 'c1', '100'))?.unavailable).toBe('not found (deleted, or not visible to the reader)');
  });

  it('a non-404 failure is recorded as the reason, and a later success clears it', async () => {
    const contents: Record<string, FakeContent> = { '100': { current: 5, missingVersions: [2] } };
    const { kvs, deps } = await setup({ contents });
    contents['100'] = { current: 5 };
    const flakyApi: ConfluenceApi = { ...deps.api, getBody: async (ref, v) => { if (v === 2) throw new ConfluenceError(503, 'x'); return deps.api.getBody(ref, v); } };
    await checkDrift('c1', { ...deps, api: flakyApi }, { reader: 'app' });
    expect((await getItem(kvs, 'c1', '100'))?.unavailable).toBe('could not be fetched (HTTP 503)');
    await checkDrift('c1', deps, { reader: 'app' });
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.unavailable).toBeUndefined();
    expect(await loadSnapshot(kvs, it2!.snapshotKeys!)).toEqual(doc('text v2'));
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
  });

  it('a 404 or 403 seen by the app persists nothing (restricted from the app looks the same) and is counted', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 3, gone: true } } });
    const before = new Map(kvs.data);
    const p = await checkDriftPage('c1', deps, { reader: 'app' });
    expect(p.events).toEqual([]);
    expect(p.notVisible).toEqual([]);
    expect(p.appUnreadable).toBe(1);
    expect(kvs.data).toEqual(before);
    expect(await checkDrift('c1', deps, { reader: 'app' })).toEqual([]);
    expect(kvs.data).toEqual(before);
  });

  it('a positive read of a trashed page by the app persists one trashed event, once', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 2, status: 'trashed' } } });
    const evs = await checkDrift('c1', deps, { reader: 'app' });
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'detected-on-load', gone: 'trashed', snapshotted: true });
    expect(await checkDrift('c1', deps, { reader: 'app' })).toEqual([]);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
  });

  it('a 404 seen by a user reader persists nothing and is reported as notVisible', async () => {
    const { kvs, deps } = await setup({ status: 'pack-built', contents: { '100': { current: 3, gone: true } } });
    const before = new Map(kvs.data);
    const p = await checkDriftPage('c1', deps);
    expect(p.events).toEqual([]);
    expect(p.notVisible).toEqual(['100']);
    expect(kvs.data).toEqual(before); // no event, no unavailable, no stale key
    expect(await checkDrift('c1', deps, { reader: 'user' })).toEqual([]);
    expect(kvs.data).toEqual(before);
  });

  it('a user reader whose pinned-version read 404s still records the edit, but not unavailable', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 5, missingVersions: [2] } } });
    const p = await checkDriftPage('c1', deps, { reader: 'user' });
    expect(p.events.map((e) => [e.kind, e.toVersion, e.snapshotted])).toEqual([['detected-on-load', 5, false]]);
    expect(p.notVisible).toEqual(['100']);
    expect((await getItem(kvs, 'c1', '100'))?.unavailable).toBeUndefined();
  });

  it('an edit detected by a user reader (successful read, higher version) persists as before', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 4 } } });
    const p = await checkDriftPage('c1', deps, { reader: 'user' });
    expect(p.events.map((e) => [e.kind, e.fromVersion, e.toVersion, e.snapshotted])).toEqual([['detected-on-load', 2, 4, true]]);
    expect(p.notVisible).toEqual([]);
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
  });

  it('a trashed page found on load is recorded as gone: trashed, and snapshotted', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 2, status: 'trashed' } } });
    const evs = await checkDrift('c1', deps);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'detected-on-load', gone: 'trashed', snapshotted: true });
    expect(await checkDrift('c1', deps)).toEqual([]);
  });

  it('does not duplicate a trashed or deleted trigger event', async () => {
    const { deps } = await setup({ contents: { '100': { current: 2, gone: true } } });
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 2 }, deps);
    expect(await checkDrift('c1', deps, { reader: 'app' })).toEqual([]);
  });

  it('a late trigger for a version the safety net already found replaces the detected event', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 4 } } });
    await checkDrift('c1', deps);
    await onContentEvent(edited(4), deps);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ kind: 'edited', toVersion: 4, actorAccountId: 'acc-editor', snapshotted: true });
  });

  it('race: a trigger landing between the safety net writing its event and re-checking leaves only the trigger event', async () => {
    const { kvs, api } = await setup({ contents: { '100': { current: 4 } } });
    let fired = false;
    const racy = { ...kvs, set: async (k: string, v: unknown) => {
      await kvs.set(k, v);
      if (k === 'hold:c1:100-v4-detected' && !fired) { fired = true; await onContentEvent(edited(4), { kvs, api, now: () => NOW }); }
    } };
    expect(await checkDrift('c1', { kvs: racy, api, now: () => NOW })).toEqual([]);
    const evs = await listHoldEvents(kvs, 'c1');
    expect(evs.map((e) => [e.kind, e.toVersion, e.actorAccountId])).toEqual([['edited', 4, 'acc-editor']]);
  });

  it('a current-version read that fails (not 404) is skipped this round, without throwing', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 4, error: new ConfluenceError(403, 'x') }, '101': { current: 3, error: new ShapeError('odd') } }, items: [{}, { contentId: '101' }] });
    expect(await checkDrift('c1', deps)).toEqual([]);
    expect((await getItem(kvs, 'c1', '100'))?.unavailable).toBeUndefined();
  });

  it('re-snapshots an item whose snapshot pointer was lost (self-heal after a lost update)', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 3 } } });
    await onContentEvent(edited(3), deps);
    const cur = (await getItem(kvs, 'c1', '100'))!;
    const { snapshotKeys: _k, ...lost } = cur;
    await kvs.set('item:c1:100', lost); // simulate a writer that lost the field
    expect(await checkDrift('c1', deps)).toEqual([]);
    expect((await getItem(kvs, 'c1', '100'))?.snapshotKeys).toEqual(['snap:c1:100:0']);
  });

  it('skips items with no pinned version', async () => {
    const { deps, calls } = await setup({ items: [{ pinnedVersion: 0, pinError: 'x', needsManualReview: true }], contents: { '100': { current: 4 } } });
    expect(await checkDrift('c1', deps)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('marks the pack stale when it creates events; returns [] for a closed case', async () => {
    const a = await setup({ status: 'pack-built', contents: { '100': { current: 4 } } });
    expect(await checkDrift('c1', a.deps)).toHaveLength(1);
    expect(await isPackStale(a.kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true);
    const quiet = await setup({ status: 'pack-built', contents: { '100': { current: 2 } } });
    expect(await checkDrift('c1', quiet.deps)).toEqual([]);
    expect(await isPackStale(quiet.kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(false);
    const b = await setup({ status: 'closed', contents: { '100': { current: 4 } } });
    expect(await checkDrift('c1', b.deps)).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it('checkDriftPage is resumable with a cursor', async () => {
    const contents = { '100': { current: 4 }, '101': { current: 1 }, '102': { current: 7 } };
    const { deps } = await setup({ contents, items: [{}, { contentId: '101', pinnedVersion: 1 }, { contentId: '102', pinnedVersion: 5 }] });
    const p1 = await checkDriftPage('c1', deps, { max: 2 });
    expect(p1.next).toBe('101');
    expect(p1.events.map((e) => e.contentId)).toEqual(['100']);
    const p2 = await checkDriftPage('c1', deps, { max: 2, cursor: p1.next });
    expect(p2.next).toBeUndefined();
    expect(p2.events.map((e) => [e.contentId, e.fromVersion, e.toVersion])).toEqual([['102', 5, 7]]);
  });
});

// ---------- snapshot completion marker ----------
describe('snapshot completion marker', () => {
  it('a dropped pointer is recovered from the stored chunks even after the page was purged (no unavailable)', async () => {
    const contents: Record<string, FakeContent> = { '100': { current: 3 } };
    const { kvs, deps, calls } = await setup({ contents });
    await onContentEvent(edited(3), deps);
    expect(kvs.data.get('snapmeta:c1:100')).toEqual({ count: 1, version: 2 });
    const { snapshotKeys: _k, ...lost } = (await getItem(kvs, 'c1', '100'))!;
    await kvs.set('item:c1:100', lost); // a reviewer's save straddled the hold's write
    contents['100'] = { current: 3, gone: true }; // ... and the page was then purged
    calls.length = 0;
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 3 }, deps);
    await checkDrift('c1', deps, { reader: 'app' });
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.snapshotKeys).toEqual(['snap:c1:100:0']);
    expect(it2?.unavailable).toBeUndefined();
    expect(calls.filter((c) => c.version === 2)).toEqual([]); // never re-fetched the pinned version
    expect(await loadSnapshot(kvs, it2!.snapshotKeys!)).toEqual(doc('text v2'));
  });

  it('loadSnapshotKeys: complete marker + chunks only; a half-written snapshot without a marker is not trusted', async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 3, gone: true } } });
    await kvs.set('snap:c1:100:0', '{"type":"doc","content":[{"type":"par'); // crashed mid-write: no marker
    expect(await loadSnapshotKeys(kvs, 'c1', '100')).toBeUndefined();
    await onContentEvent({ contentId: '100', kind: 'deleted', newVersion: 3 }, deps);
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.snapshotKeys).toBeUndefined();
    expect(it2?.unavailable).toBe('deleted');
    // A marker whose chunks are missing is not trusted either.
    await kvs.set('snapmeta:c1:100', { count: 2, version: 2 });
    expect(await loadSnapshotKeys(kvs, 'c1', '100')).toBeUndefined();
    // A complete one is.
    const keys = await saveSnapshot(kvs, 'c1', '100', doc('x'), 2);
    expect(await loadSnapshotKeys(kvs, 'c1', '100')).toEqual(keys);
  });

  it('deleteCaseData removes snapshot markers and the stale key', async () => {
    const { kvs, deps } = await setup({ status: 'pack-built', contents: { '100': { current: 3 } } });
    await onContentEvent(edited(3), deps);
    expect(kvs.data.has('snapmeta:c1:100')).toBe(true);
    expect([...kvs.data.keys()].some((k) => k.startsWith('stale:c1:'))).toBe(true);
    await deleteCaseData(kvs, 'c1');
    expect([...kvs.data.keys()]).toEqual([]);
  });
});

// ---------- concurrency: field ownership ----------
describe('concurrent writers', () => {
  it("a reviewer's saveItem from a stale copy does not erase the hold's snapshot", async () => {
    const { kvs, deps } = await setup({ contents: { '100': { current: 3 } } });
    const stale = (await getItem(kvs, 'c1', '100'))!; // reviewer read before the trigger
    await onContentEvent(edited(3), deps);
    await saveItem(kvs, { ...stale, decision: 'disclose' });
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.decision).toBe('disclose');
    expect(it2?.snapshotKeys).toEqual(['snap:c1:100:0']);
  });

  it("a stale copy cannot bring back 'unavailable' once a snapshot exists", async () => {
    const { kvs } = await setup();
    await saveItem(kvs, { ...(await getItem(kvs, 'c1', '100'))!, snapshotKeys: ['snap:c1:100:0'] });
    await saveItem(kvs, { ...(await getItem(kvs, 'c1', '100'))!, snapshotKeys: undefined, unavailable: 'deleted' });
    const it2 = await getItem(kvs, 'c1', '100');
    expect(it2?.snapshotKeys).toEqual(['snap:c1:100:0']);
    expect(it2?.unavailable).toBeUndefined();
  });
});

// ---------- content index ----------
describe('content index', () => {
  it('deleteCaseData removes the case index entries and nothing of other cases', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...caseBase, id: 'c1' });
    await createCase(kvs, { ...caseBase, id: 'c2' });
    await upsertItem(kvs, item({ caseId: 'c1' }));
    await upsertItem(kvs, item({ caseId: 'c1', contentId: '200' }));
    await upsertItem(kvs, item({ caseId: 'c2' }));
    expect([...kvs.data.keys()].filter((k) => k.startsWith('idx:')).sort()).toEqual(['idx:100:c1', 'idx:100:c2', 'idx:200:c1']);
    await deleteCaseData(kvs, 'c1');
    expect([...kvs.data.keys()].filter((k) => k.startsWith('idx:'))).toEqual(['idx:100:c2']);
  });
});

// ---------- payload parsing ----------
describe('parseContentEvent', () => {
  const base = { atlassianId: 'acc-editor', eventCreatedDate: '2026-12-14T09:43:16.370Z', selfGenerated: false };
  it('parses the verified page update payload', () => {
    expect(parseContentEvent({ ...base, eventType: 'avi:confluence:updated:page', updateTrigger: 'edit_page', content: { id: '4325377', type: 'page', status: 'current', version: { by: { accountId: 'acc-editor' }, number: 4 } } }))
      .toEqual({ contentId: '4325377', kind: 'edited', newVersion: 4, actorAccountId: 'acc-editor', at: '2026-12-14T09:43:16.370Z' });
  });
  it('maps trashed and deleted, for pages, blog posts and comments', () => {
    const p = (eventType: string) => parseContentEvent({ ...base, eventType, content: { id: '1', type: 'page', version: { number: 3 } } })?.kind;
    expect(p('avi:confluence:trashed:page')).toBe('trashed');
    expect(p('avi:confluence:trashed:blogpost')).toBe('trashed');
    expect(p('avi:confluence:deleted:page')).toBe('deleted');
    expect(p('avi:confluence:deleted:comment')).toBe('deleted');
    expect(p('avi:confluence:updated:comment')).toBe('edited');
    expect(p('avi:confluence:updated:blogpost')).toBe('edited');
  });
  it('falls back to version.by for the actor', () => {
    expect(parseContentEvent({ eventType: 'avi:confluence:updated:page', content: { id: '1', version: { number: 2, by: { accountId: 'acc-b' } } } })?.actorAccountId).toBe('acc-b');
  });
  it('rejects unknown events and malformed ids', () => {
    expect(parseContentEvent({ ...base, eventType: 'avi:confluence:created:page', content: { id: '1' } })).toBeUndefined();
    expect(parseContentEvent({ ...base, eventType: 'avi:confluence:updated:page', content: { id: '1:2' } })).toBeUndefined();
    expect(parseContentEvent({ ...base, eventType: 'avi:confluence:updated:page', content: { id: 12 } })).toBeUndefined();
    expect(parseContentEvent(null)).toBeUndefined();
  });
});

describe('isGoneEvent', () => {
  const ev = (over: Record<string, unknown>) => ({ caseId: 'c1', id: 'x', contentId: '100', fromVersion: 2, at: NOW, snapshotted: true, kind: 'edited', ...over }) as never;
  it('counts trashed, deleted and detected-on-load with gone trashed or missing; nothing else', () => {
    expect(isGoneEvent(ev({ kind: 'trashed' }))).toBe(true);
    expect(isGoneEvent(ev({ kind: 'deleted' }))).toBe(true);
    expect(isGoneEvent(ev({ kind: 'detected-on-load', gone: 'trashed' }))).toBe(true);
    expect(isGoneEvent(ev({ kind: 'detected-on-load', gone: 'missing' }))).toBe(true);
    expect(isGoneEvent(ev({ kind: 'detected-on-load' }))).toBe(false);
    expect(isGoneEvent(ev({ kind: 'edited', toVersion: 3 }))).toBe(false);
  });
});
