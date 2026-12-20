import { describe, it, expect } from 'vitest';
import { buildPack, PACK_PARENT_TITLE, type PackDeps, type PackProgress } from '../../src/services/packService';
import { ConfluenceError, PurgeFailed, type ConfluenceWriteApi, type ContentRef } from '../../src/confluenceApi';
import type { AdfNode } from '../../src/engine/types';
import { adfText } from '../../src/engine/pack';
import { createCase, getCase, updateCase } from '../../src/store/cases';
import { getItem, patchItemHold, upsertItem } from '../../src/store/items';
import { addAudit, listAudit } from '../../src/store/audit';
import { addExtraPeople, saveKnownPeople } from '../../src/store/people';
import { addHoldEvent, listHoldEvents } from '../../src/store/holdEvents';
import { addSearchRun } from '../../src/store/searchRuns';
import { saveSnapshot } from '../../src/store/snapshots';
import { writeSpanChunks } from '../../src/store/spans';
import { isPackStale, markPackStale } from '../../src/store/stale';
import { getSettings, saveSettings } from '../../src/store/settings';
import type { CaseStatus, Item } from '../../src/store/types';
import { memoryKvs } from '../store/memoryKvs';

const doc = (text: string): AdfNode => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const PINNED = 'Jordan Rivers met Sam Lee. Mail sam.lee@example.com or call 07700 900123.';
const CURRENT = 'CURRENT VERSION TEXT that must never reach the pack';
const BASE = 'https://acme.atlassian.net/wiki';

interface Content { pinnedText?: string; current?: number; bodyStatus?: number; probe?: 'ok' | 'notFound' | 'forbidden'; currentStatus?: number }

function fakeApi(contents: Record<string, Content>, opts: { restrictFails?: boolean; deleteFails?: boolean; purgeFails?: boolean; readBack?: 'asSet' | 'noGroup' | 'noUser' | 'error'; parentExists?: boolean; existingPage?: { id: string; title: string; version: number } | 'gone' } = {}) {
  const log: string[] = [];
  const bodyReads: { id: string; version: number | undefined }[] = [];
  const pages = new Map<string, { title: string; version: number; adf: AdfNode; parentId?: string; spaceId: string }>();
  if (opts.existingPage && opts.existingPage !== 'gone') pages.set(opts.existingPage.id, { title: opts.existingPage.title, version: opts.existingPage.version, adf: doc('old pack'), spaceId: 'sp1' });
  let nextId = 9000;
  const restrictions = new Map<string, { userIds: string[]; groupIds: string[] }>();
  const api: ConfluenceWriteApi = {
    async search() { throw new Error('n/a'); },
    async versionsAt() { throw new Error('n/a'); },
    async listSpacesAsUser() { return []; }, async listSpacesAsApp() { return []; },
    async canRead(ref: ContentRef) { return contents[ref.contentId]?.probe ?? 'ok'; },
    async getBody(ref: ContentRef, version?: number) {
      bodyReads.push({ id: ref.contentId, version });
      const c = contents[ref.contentId] ?? {};
      if (version === undefined) {
        if (c.currentStatus) throw new ConfluenceError(c.currentStatus, `HTTP ${c.currentStatus}`);
        return { adf: doc(CURRENT), version: c.current ?? 2 };
      }
      if (c.bodyStatus) throw new ConfluenceError(c.bodyStatus, `HTTP ${c.bodyStatus}`);
      return { adf: doc(c.pinnedText ?? PINNED), version, when: '2026-11-20T08:00:00.000Z' };
    },
    async getSpace(key) { log.push(`getSpace ${key}`); return key === 'NOPE' ? undefined : { id: 'sp1', base: BASE }; },
    async findPage(spaceId, title) { log.push(`findPage ${spaceId} ${title}`); return opts.parentExists ? 'parent-1' : [...pages.entries()].find(([, p]) => p.title === title)?.[0]; },
    async getPage(id) {
      log.push(`getPage ${id}`);
      const p = pages.get(id);
      if (!p) throw new ConfluenceError(404, 'HTTP 404');
      return { id, title: p.title, version: p.version, url: `${BASE}/spaces/X/pages/${id}`, base: BASE };
    },
    async createPage(p) {
      const id = String(nextId++);
      log.push(`createPage ${p.title} parent=${p.parentId ?? '-'}`);
      pages.set(id, { title: p.title, version: 1, adf: p.adf, spaceId: p.spaceId, ...(p.parentId ? { parentId: p.parentId } : {}) });
      return { id, title: p.title, version: 1, url: `${BASE}/spaces/X/pages/${id}`, base: BASE };
    },
    async updatePage(p) {
      log.push(`updatePage ${p.id} v${p.version} ${p.title}`);
      const cur = pages.get(p.id);
      if (!cur) throw new ConfluenceError(404, 'HTTP 404');
      if (p.version !== cur.version + 1 || p.title !== cur.title) throw new ConfluenceError(409, 'conflict');
      pages.set(p.id, { ...cur, version: p.version, adf: p.adf });
      return { id: p.id, title: p.title, version: p.version, url: `${BASE}/spaces/X/pages/${p.id}`, base: BASE };
    },
    async setRestrictions(id, r) {
      log.push(`setRestrictions ${id} users=${r.userIds.join(',')} groups=${r.groupIds.join(',')}`);
      if (opts.restrictFails) throw new ConfluenceError(400, 'evicts current user');
      restrictions.set(id, r);
    },
    async getRestrictions(id) {
      log.push(`getRestrictions ${id}`);
      if (opts.readBack === 'error') throw new ConfluenceError(500, 'HTTP 500');
      const r = restrictions.get(id) ?? { userIds: [], groupIds: [] };
      const v = opts.readBack === 'noGroup' ? { ...r, groupIds: [] } : opts.readBack === 'noUser' ? { ...r, userIds: ['someone-else'] } : r;
      return { read: v, update: v };
    },
    async deletePage(id) {
      log.push(`deletePage ${id}`);
      if (opts.deleteFails) throw new ConfluenceError(500, 'HTTP 500');
      if (opts.purgeFails) { pages.delete(id); throw new PurgeFailed(id, 500); }
      pages.delete(id);
    },
  };
  return { api, log, bodyReads, pages };
}

const caseBase = { ownerAccountId: 'acc-owner', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' }, regime: 'UK' as const, receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: false } };
const item = (over: Partial<Item> = {}): Item => ({ caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'One to one', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'disclose', ambiguousConfirmed: false, specialHints: [], ...over });
const NOW = '2026-12-20T12:00:00.000Z';

async function setup(o: { status?: CaseStatus; items?: Partial<Item>[]; people?: string[] | null; contents?: Record<string, Content>; api?: Parameters<typeof fakeApi>[1]; packPageId?: string; clock?: () => number } = {}) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid-team' });
  await createCase(kvs, { ...caseBase, id: 'c1', status: o.status ?? 'reviewing', ...(o.packPageId ? { packPageId: o.packPageId } : {}) });
  for (const i of o.items ?? [{}]) await upsertItem(kvs, item(i));
  if (o.people !== null) await saveKnownPeople(kvs, 'c1', o.people ?? ['Sam Lee']);
  await addSearchRun(kvs, { caseId: 'c1', at: '2026-12-02T09:00:00.000Z', byAccountId: 'acc-staff', queries: [{ cql: 'text ~ "\\"Jordan Rivers\\""', hits: 1 }], newItems: 1, coverage: { searchedSpaces: ['HR'], gapSpaces: [], outOfScope: [] } });
  const fake = fakeApi(o.contents ?? {}, o.api);
  const deps: PackDeps = { kvs, api: fake.api, now: () => NOW, ...(o.clock ? { clock: o.clock } : {}) };
  return { kvs, deps, ...fake };
}

async function run(deps: PackDeps, who = 'u1', spaceKey: string | null = 'HR'): Promise<Extract<PackProgress, { done: true }>> {
  let p = await buildPack('c1', who, deps, spaceKey ? { spaceKey } : {});
  for (let i = 0; !p.done && i < 50; i++) p = await buildPack('c1', who, deps, { cursor: p.cursor, ...(spaceKey ? { spaceKey } : {}) });
  if (!p.done) throw new Error('did not finish');
  return p;
}
const packText = (pages: ReturnType<typeof fakeApi>['pages'], id: string) => adfText(pages.get(id)!.adf);
const writes = (log: string[]) => log.filter((l) => /^(createPage|updatePage|setRestrictions|deletePage)/.test(l));
const reads = (log: string[]) => log.filter((l) => /^getRestrictions/.test(l));

describe('buildPack: first build', () => {
  it('creates "Disclosure packs" if missing, creates the pack under it with no content, restricts it to the caller + case team, THEN writes the body', async () => {
    const { kvs, deps, log, pages } = await setup();
    const r = await run(deps);
    expect(writes(log)).toEqual([
      `createPage ${PACK_PARENT_TITLE} parent=-`,
      'createPage Disclosure pack: c1 parent=9000',
      'setRestrictions 9001 users=u1 groups=gid-team',
      'updatePage 9001 v2 Disclosure pack: c1',
    ]);
    expect(r).toMatchObject({ done: true, pageId: '9001', url: `${BASE}/spaces/X/pages/9001` });
    // The page is unrestricted only while it holds no case content.
    expect(pages.get('9001')!.version).toBe(2);
    const text = packText(pages, '9001');
    expect(text).toContain('Jordan Rivers met █████ [third party]. Mail █████ [contact details] or call █████ [contact details].');
    expect(text).not.toContain('Sam Lee');
    const c = (await getCase(kvs, 'c1'))!;
    expect(c).toMatchObject({ status: 'pack-built', packPageId: '9001', packBuiltAt: NOW, packStale: false });
    expect(await isPackStale(kvs, 'c1', c.packBuiltAt!)).toBe(false);
    const audit = (await listAudit(kvs, 'c1')).find((a) => a.what === 'pack-built')!;
    expect(audit).toMatchObject({ who: 'u1', at: NOW, after: { pageId: '9001', packBuiltAt: NOW } });
  });

  it('reuses an existing "Disclosure packs" parent', async () => {
    const { deps, log } = await setup({ api: { parentExists: true } });
    await run(deps);
    expect(writes(log)[0]).toBe('createPage Disclosure pack: c1 parent=parent-1');
  });

  it('needs a space on the first build, and refuses an unknown one', async () => {
    const a = await setup();
    await expect(run(a.deps, 'u1', null)).rejects.toThrow(/space/i);
    const b = await setup();
    await expect(run(b.deps, 'u1', 'NOPE')).rejects.toThrow(/space/i);
    expect(writes(b.log)).toEqual([]);
  });

  it('restriction failure: deletes (and purges) the page, throws, and records nothing', async () => {
    const { kvs, deps, log, pages } = await setup({ api: { restrictFails: true } });
    await expect(run(deps)).rejects.toThrow('Pack not created: restrictions failed');
    expect(writes(log)).toEqual([
      `createPage ${PACK_PARENT_TITLE} parent=-`,
      'createPage Disclosure pack: c1 parent=9000',
      'setRestrictions 9001 users=u1 groups=gid-team',
      'deletePage 9001',
    ]);
    expect(pages.has('9001')).toBe(false);
    const c = (await getCase(kvs, 'c1'))!;
    expect(c.packPageId).toBeUndefined();
    expect(c.status).toBe('reviewing');
    expect((await listAudit(kvs, 'c1')).some((a) => a.what === 'pack-built')).toBe(false);
  });

  it('restriction failure and delete failure: still throws; the leftover page holds no case content', async () => {
    const { deps, pages } = await setup({ api: { restrictFails: true, deleteFails: true } });
    await expect(run(deps)).rejects.toThrow('Pack not created: restrictions failed');
    expect(packText(pages, '9001')).not.toContain('Jordan');
  });
});

describe('buildPack: rebuild', () => {
  it('updates the SAME page (version + 1, same title), re-applying restrictions first; clears old stale marks', async () => {
    const { kvs, deps, log, pages } = await setup({ status: 'pack-built', packPageId: '555', api: { existingPage: { id: '555', title: 'Disclosure pack: c1 (renamed by hand)', version: 4 } } });
    await markPackStale(kvs, 'c1', '2026-12-19T00:00:00.000Z');
    const r = await run(deps, 'u2', null);
    expect(writes(log)).toEqual(['setRestrictions 555 users=u2 groups=gid-team', 'updatePage 555 v5 Disclosure pack: c1 (renamed by hand)']);
    expect(r.pageId).toBe('555');
    expect(packText(pages, '555')).toContain('Jordan Rivers met');
    expect(await isPackStale(kvs, 'c1', NOW)).toBe(false);
    expect([...kvs.data.keys()].filter((k) => k.startsWith('stale:'))).toEqual([]);
    expect((await getCase(kvs, 'c1'))!.status).toBe('pack-built');
  });

  it('rebuild: a restriction failure leaves the page body untouched', async () => {
    const { deps, log, pages } = await setup({ status: 'pack-built', packPageId: '555', api: { existingPage: { id: '555', title: 'P', version: 4 }, restrictFails: true } });
    await expect(run(deps, 'u1', null)).rejects.toThrow(/restrictions failed/);
    expect(writes(log)).toEqual(['setRestrictions 555 users=u1 groups=gid-team']);
    expect(packText(pages, '555')).toBe('old pack');
  });

  it('rebuild when the pack page was deleted: creates a new one only if a space is given', async () => {
    const a = await setup({ status: 'pack-built', packPageId: '555', api: { existingPage: 'gone' } });
    await expect(run(a.deps, 'u1', null)).rejects.toThrow(/no longer exists/);
    const b = await setup({ status: 'pack-built', packPageId: '555', api: { existingPage: 'gone' } });
    expect((await run(b.deps, 'u1', 'HR')).pageId).toBe('9001');
  });
});

describe('buildPack: text source', () => {
  it('renders from the pinned version (never the current one), through the review redaction', async () => {
    const { deps, pages, bodyReads } = await setup({ contents: { '100': { current: 7 } } });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toContain('Jordan Rivers met █████ [third party]');
    expect(text).not.toContain('CURRENT');
    // every body read of the pinned item asked for version 2, except the drift check's current-version read
    expect(bodyReads.filter((b) => b.version !== undefined).every((b) => b.version === 2)).toBe(true);
  });

  it('uses the snapshot when the item has snapshotKeys, with no pinned-version read', async () => {
    const { kvs, deps, pages, bodyReads } = await setup();
    const keys = await saveSnapshot(kvs, 'c1', '100', doc('Snapshot says Jordan Rivers met Sam Lee'), 2);
    await patchItemHold(kvs, 'c1', '100', { snapshotKeys: keys });
    await run(deps);
    expect(packText(pages, '9001')).toContain('Snapshot says Jordan Rivers met █████ [third party]');
    expect(bodyReads.filter((b) => b.version !== undefined)).toEqual([]);
  });

  it('applies the item overrides and the case policy exactly as the review view does', async () => {
    const { deps, pages } = await setup({ items: [{ overrides: [{ start: 18, end: 25, action: 'reveal' }] }] });
    await run(deps);
    expect(packText(pages, '9001')).toContain('Jordan Rivers met Sam Lee.');
  });

  it('runs the drift safety net first: a change found now shows up as a hold event in the pack', async () => {
    const { kvs, deps, pages } = await setup({ contents: { '100': { current: 4 } } });
    await run(deps);
    expect((await listHoldEvents(kvs, 'c1')).map((e) => e.id)).toEqual(['100-v4-detected']);
    expect(packText(pages, '9001')).toMatch(/v2 → v4/);
  });

  it('the drift check resumes across calls inside the time budget; only the starter continues', async () => {
    let t = 0;
    const items = Array.from({ length: 30 }, (_, i) => ({ contentId: String(100 + i), title: `Item ${i}`, decision: 'withhold' as const, withholdReason: 'not about subject' }));
    const { deps } = await setup({ items, clock: () => (t += 11000) });
    const first = await buildPack('c1', 'u1', deps, { spaceKey: 'HR' });
    expect(first.done).toBe(false);
    if (first.done) return;
    expect(first.phase).toBe('drift');
    await expect(buildPack('c1', 'u2', deps, { cursor: first.cursor, spaceKey: 'HR' })).rejects.toThrow(/started by someone else/);
    await expect(buildPack('c1', 'u1', deps, { cursor: 'forged', spaceKey: 'HR' })).rejects.toThrow(/start again/i);
    let p: PackProgress = first;
    for (let i = 0; !p.done && i < 50; i++) p = await buildPack('c1', 'u1', deps, { cursor: p.cursor, spaceKey: 'HR' });
    expect(p.done).toBe(true);
    expect(await deps.kvs.listByPrefix('packrun:c1:')).toEqual([]);
  });
});

describe('buildPack: unavailable request-time versions', () => {
  it('an item whose content was deleted after the request (trigger event, no snapshot) renders as unavailable; the build does not throw', async () => {
    const { kvs, deps, pages } = await setup({ contents: { '100': { bodyStatus: 404, currentStatus: 404, probe: 'notFound' } } });
    await addHoldEvent(kvs, { id: '100-deleted', caseId: 'c1', contentId: '100', fromVersion: 2, at: '2026-12-10T00:00:00.000Z', kind: 'deleted', snapshotted: false });
    await patchItemHold(kvs, 'c1', '100', { unavailable: 'deleted' });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toContain('Version from the request date unavailable: it no longer exists');
    expect(text).toContain('request-date version unavailable: deleted');
    expect(text).not.toContain('CURRENT');
    expect(text).not.toContain('Sam Lee');
  });

  it('a pinned version purged from the history (page still readable) renders as unavailable, never the current text', async () => {
    const { deps, pages } = await setup({ contents: { '100': { bodyStatus: 404, current: 6, probe: 'ok' } } });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toMatch(/request-date version unavailable: .*v2.*no longer/);
    expect(text).not.toContain('CURRENT');
  });
});

describe('buildPack: refusals (fail closed; nothing is written to Confluence)', () => {
  const refuses = async (s: Awaited<ReturnType<typeof setup>>, msg: RegExp | string) => {
    await expect(run(s.deps)).rejects.toThrow(msg);
    expect(writes(s.log)).toEqual([]);
    expect((await getCase(s.kvs, 'c1'))!.status).not.toBe('pack-built');
  };

  it('an undecided item', async () => {
    await refuses(await setup({ items: [{}, { contentId: '101', title: 'Still open', decision: 'unreviewed' }] }), /Still need a decision.*Still open/);
  });
  it.each([
    [{ needsManualReview: true, manualReviewReason: 'no highlight found' }, /no highlight found/],
    [{ pinError: 'versions failed', pinnedVersion: 0 }, /versions failed/],
    [{ readError: 'HTTP 500' }, /could not read the text: HTTP 500/],
  ] as [Partial<Item>, RegExp][])('a disclosed item that is unresolved (%o)', async (over, msg) => {
    await refuses(await setup({ items: [over] }), msg);
  });
  it('the people list was never saved', async () => {
    await refuses(await setup({ people: null }), /other people in this case is incomplete/);
  });
  it('a stale override', async () => {
    await refuses(await setup({ items: [{ overrides: [{ start: 1, end: 4, action: 'reveal' }] }] }), /manual redaction/);
  });
  it('an item the builder cannot read', async () => {
    await refuses(await setup({ items: [{ title: 'Secret HR page' }], contents: { '100': { bodyStatus: 403 } } }), "You cannot open: Secret HR page");
    await refuses(await setup({ items: [{ title: 'Hidden' }], contents: { '100': { bodyStatus: 404, probe: 'notFound' } } }), "You cannot open: Hidden");
  });
  it('a snapshot exists but the builder lost access (no gone event)', async () => {
    const s = await setup({ items: [{ title: 'Moved space' }], contents: { '100': { probe: 'forbidden' } } });
    const keys = await saveSnapshot(s.kvs, 'c1', '100', doc('held text'), 2);
    await patchItemHold(s.kvs, 'c1', '100', { snapshotKeys: keys });
    await refuses(s, "You cannot open: Moved space");
  });
  it('an unconfirmed ambiguous item (current or stored spans)', async () => {
    await refuses(await setup({ contents: { '100': { pinnedText: 'Jordan came by.' } } }), /Still need checking in Check/);
    const s = await setup({ contents: { '100': { pinnedText: 'nothing here' } }, items: [{ spans: [], spanChunks: 1 }] });
    await writeSpanChunks(s.kvs, 'c1', '100', [{ start: 0, end: 6, type: 'subject_ambiguous' }]);
    await refuses(s, /Still need checking in Check/);
  });
  it('a confirmed ambiguous item builds', async () => {
    const s = await setup({ contents: { '100': { pinnedText: 'Jordan came by.' } }, items: [{ ambiguousConfirmed: true }] });
    expect((await run(s.deps)).done).toBe(true);
  });
  it('a transient read failure blocks rather than claiming "unavailable"', async () => {
    await refuses(await setup({ items: [{ title: 'Flaky' }], contents: { '100': { bodyStatus: 500 } } }), /Could not load.*Flaky/);
  });
  it('a search that has not finished, or is still running', async () => {
    await refuses(await setup({ status: 'searching' }), /search/i);
    const s = await setup();
    await s.kvs.set('srch:c1:run1', { by: 'u1' });
    await refuses(s, /search/i);
  });
  it('lists every blocker at once', async () => {
    const s = await setup({ items: [{ title: 'A', decision: 'unreviewed' }, { contentId: '101', title: 'B', readError: 'x' }] });
    const err = await run(s.deps).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/A/);
    expect((err as Error).message).toMatch(/B/);
  });
  it('a closed case', async () => {
    const s = await setup({ status: 'closed' });
    await expect(run(s.deps)).rejects.toThrow(/closed/);
  });
});

describe('buildPack: withheld and titles', () => {
  it('withheld items list title (redacted), reason and link, never content; titles are redacted everywhere', async () => {
    const { deps, pages, bodyReads } = await setup({ items: [{}, { contentId: '101', title: 'Notes on Sam Lee (sam.lee@example.com)', decision: 'withhold', withholdReason: 'legal privilege' }] });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toContain('Notes on █████ [third party] (█████ [contact details])');
    expect(text).toContain('legal privilege');
    expect(text).toContain(`${BASE}/pages/viewpage.action?pageId=101`);
    expect(text).not.toContain('Sam Lee');
    expect(text).not.toContain('sam.lee@');
    // the withheld item's body is never read for the pack (only the drift check's current-version read)
    expect(bodyReads.filter((b) => b.id === '101' && b.version !== undefined)).toEqual([]);
  });
});

describe('buildPack: names added to the case (sample colleagues)', () => {
  const TEXT = 'Jordan Rivers met Sam Patel and Priya Nair. Mail sam.patel@example.com.';
  it('redacts them in the pack body and titles when staff names are off; shows them when on; subject untouched', async () => {
    const { kvs, deps, pages } = await setup({ people: [], items: [{ title: 'Notes with Sam Patel' }], contents: { '100': { pinnedText: TEXT } } });
    await addExtraPeople(kvs, 'c1', ['Sam Patel', 'Priya Nair']);
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toContain('Jordan Rivers met █████ [third party] and █████ [third party]. Mail █████ [contact details].');
    expect(text).not.toMatch(/Sam Patel|Priya Nair/);
    await updateCase(kvs, 'c1', { status: 'reviewing', policy: { discloseStaffNames: true } });
    await run(deps);
    const shown = packText(pages, '9001');
    expect(shown).toContain('Jordan Rivers met Sam Patel and Priya Nair. Mail █████ [contact details].');
  });

  it('do not lift the people-list gate when no search ever saved the harvested set', async () => {
    const { kvs, deps, log } = await setup({ people: null, contents: { '100': { pinnedText: TEXT } } });
    await addExtraPeople(kvs, 'c1', ['Sam Patel']);
    await expect(run(deps)).rejects.toThrow(/other people in this case is incomplete/);
    expect(writes(log)).toEqual([]);
  });
});

describe('buildPack: status', () => {
  it('after a build, a later change makes isPackStale(packBuiltAt) true', async () => {
    const { kvs, deps } = await setup();
    await run(deps);
    await updateCase(kvs, 'c1', { status: 'reviewing' });
    await markPackStale(kvs, 'c1', '2026-12-21T00:00:00.000Z');
    expect(await isPackStale(kvs, 'c1', (await getCase(kvs, 'c1'))!.packBuiltAt!)).toBe(true);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('disclose');
  });
});

describe('staff free text', () => {
  it('withheld free-text reasons and out-of-scope reasons are redacted like titles', async () => {
    const { kvs, deps, pages } = await setup({ items: [{}, { contentId: '101', title: 'T2', decision: 'withhold', withholdReason: 'other:Sam Lee asked, call 07700 900456' }] });
    await addSearchRun(kvs, { caseId: 'c1', at: '2026-12-03T09:00:00.000Z', byAccountId: 'acc-staff', queries: [], newItems: 0, coverage: { searchedSpaces: ['HR'], gapSpaces: [], outOfScope: [{ space: 'LEGAL', reason: 'Sam Lee keeps privileged notes here' }] } });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).not.toContain('Sam Lee');
    expect(text).not.toContain('07700 900456');
    expect(text).toContain('Other: █████ [third party] asked, call █████ [contact details]');
    expect(text).toContain('LEGAL (█████ [third party] keeps privileged notes here)');
  });

  it('the requester-facing reason of an "other" withhold is redacted like the rest', async () => {
    const { deps, pages } = await setup({ items: [{}, { contentId: '101', title: 'T2', decision: 'withhold', withholdReason: 'other:internal', requesterReason: 'Sam Lee asked us not to share it' }] });
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).not.toContain('Sam Lee');
    expect(text).toContain('Other: █████ [third party] asked us not to share it');
  });

  it('deciders appear by display name, or "a case-team member" when the lookup fails; never as mentions', async () => {
    const { kvs, deps, pages } = await setup({ items: [{}, { contentId: '101', title: 'T2', decision: 'withhold', withholdReason: 'legal privilege' }] });
    await addAudit(kvs, { caseId: 'c1', at: '2026-12-10T00:00:00.000Z', who: 'acc-known', what: 'decision', itemId: '100' });
    await addAudit(kvs, { caseId: 'c1', at: '2026-12-11T00:00:00.000Z', who: 'acc-unknown', what: 'decision', itemId: '101' });
    deps.api.userName = async (id) => { if (id === 'acc-known') return 'Robin Case'; throw new Error('HTTP 403'); };
    await run(deps);
    const text = packText(pages, '9001');
    expect(text).toContain('Robin Case on 2026-12-10');
    expect(text).toContain('a case-team member on 2026-12-11');
    expect(JSON.stringify(pages.get('9001')!.adf)).not.toMatch(/"mention"|acc-known|acc-unknown/);
  });

  it('(a) restrictions are read back before the body: first build rolls back if the group or caller is missing', async () => {
    for (const readBack of ['noGroup', 'noUser', 'error'] as const) {
      const { kvs, deps, log, pages } = await setup({ api: { readBack } });
      await expect(run(deps)).rejects.toThrow('Pack not created: restrictions failed');
      expect(writes(log)).toEqual([`createPage ${PACK_PARENT_TITLE} parent=-`, 'createPage Disclosure pack: c1 parent=9000', 'setRestrictions 9001 users=u1 groups=gid-team', 'deletePage 9001']);
      expect(pages.has('9001')).toBe(false);
      expect((await getCase(kvs, 'c1'))!.packPageId).toBeUndefined();
    }
  });

  it('(a) the read-back happens between restricting and writing the body', async () => {
    const { deps, log } = await setup();
    await run(deps);
    const i = log.indexOf('setRestrictions 9001 users=u1 groups=gid-team');
    expect(log[i + 1]).toBe('getRestrictions 9001');
    expect(log[i + 2]).toBe('updatePage 9001 v2 Disclosure pack: c1');
  });

  it('(a) rebuild: a failed read-back refuses and leaves the existing body', async () => {
    const { deps, log, pages } = await setup({ status: 'pack-built', packPageId: '555', api: { existingPage: { id: '555', title: 'P', version: 4 }, readBack: 'noGroup' } });
    await expect(run(deps, 'u1', null)).rejects.toThrow(/Pack not updated: restrictions failed/);
    expect(writes(log)).toEqual(['setRestrictions 555 users=u1 groups=gid-team']);
    expect(reads(log)).toEqual(['getRestrictions 555']);
    expect(packText(pages, '555')).toBe('old pack');
  });

  it('(b) a WITHHELD item the builder cannot see (drift notVisible) also blocks', async () => {
    const s = await setup({ items: [{}, { contentId: '101', title: 'Hidden withheld', decision: 'withhold', withholdReason: 'legal privilege' }], contents: { '101': { currentStatus: 404, probe: 'notFound' } } });
    await expect(run(s.deps)).rejects.toThrow("You cannot open: Hidden withheld");
    expect(writes(s.log)).toEqual([]);
  });

  it('(b) an item known to be gone (gone hold event) is not "not visible"', async () => {
    const s = await setup({ items: [{}, { contentId: '101', title: 'Deleted withheld', decision: 'withhold', withholdReason: 'legal privilege' }], contents: { '101': { currentStatus: 404 } } });
    await addHoldEvent(s.kvs, { id: '101-deleted', caseId: 'c1', contentId: '101', fromVersion: 2, at: '2026-12-10T00:00:00.000Z', kind: 'deleted', snapshotted: false });
    expect((await run(s.deps)).done).toBe(true);
  });

  it('(c) trashed but not purged: says so', async () => {
    const { deps } = await setup({ api: { restrictFails: true, purgeFails: true } });
    const err = (await run(deps).catch((e: Error) => e)) as Error;
    expect(err.message).toContain('Pack not created: restrictions failed');
    expect(err.message).toMatch(/trashed but not purged/);
    expect(err.message).not.toMatch(/could not be deleted/);
  });

  it('(b) a withheld item whose pinned version was purged (page still readable) does not block', async () => {
    const s = await setup({ items: [{}, { contentId: '101', title: 'Edited withheld', decision: 'withhold', withholdReason: 'legal privilege' }], contents: { '101': { current: 5, bodyStatus: 404, probe: 'ok' } } });
    expect((await run(s.deps)).done).toBe(true);
  });
});

