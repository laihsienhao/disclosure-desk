import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeHandlers } from '../../src/resolvers/handlers';
import { makeGuards } from '../../src/guarded';

import { memoryKvs } from '../store/memoryKvs';
import { getSettings, saveSettings } from '../../src/store/settings';
import { getCase, CaseBeingDeleted } from '../../src/store/cases';
import { upsertItem } from '../../src/store/items';
import { addHoldEvent } from '../../src/store/holdEvents';
import { addSearchRun } from '../../src/store/searchRuns';
import { markPackStale } from '../../src/store/stale';
import { writeSpanChunks } from '../../src/store/spans';
import { ConfluenceError, type ConfluenceWriteApi } from '../../src/confluenceApi';
import type { Item } from '../../src/store/types';
import { saveKnownPeople } from '../../src/store/people';
import { listAudit } from '../../src/store/audit';
import { ok, strict } from './ok';

const api: ConfluenceWriteApi = {
  search: async () => ({ results: [] }),
  getBody: async () => ({ adf: { type: 'doc', content: [] }, version: 1 }),
  versionsAt: async () => [{ number: 1, when: '2026-11-01T00:00:00.000Z' }],
  canRead: async () => 'ok',
  listSpacesAsUser: async () => ['HR', 'ENG', '~712020:abc'],
  listSpacesAsApp: async () => ['ENG', 'HR', 'SECRET'],
  getSpace: async () => ({ id: '1', base: 'https://x/wiki' }),
  findPage: async () => undefined,
  getPage: async (id) => ({ id, title: 'Disclosure pack', version: 3, url: `https://x/wiki/spaces/HR/pages/${id}` }),
  createPage: async (p) => ({ id: '3', title: p.title, version: 1 }),
  updatePage: async (p) => ({ id: p.id, title: p.title, version: p.version }),
  setRestrictions: async () => {},
  getRestrictions: async () => ({ read: { userIds: [], groupIds: [] }, update: { userIds: [], groupIds: [] } }),
  deletePage: async () => {},
};

async function setup(member = true, a: ConfluenceWriteApi = api) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid' });
  const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => member) });
  const raw = makeHandlers({ guardedResolver: guards.guardedResolver, kvs, api: () => a });
  return { kvs, h: strict(raw), raw };
}
const req = <P>(payload: P, accountId = 'u1') => ({ payload, context: { accountId } });
const subject = { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' };
const item = (caseId: string, contentId: string, extra: Partial<Item> = {}): Item => ({
  caseId, contentId, type: 'page', spaceKey: 'HR', title: `Page ${contentId}`, pinnedVersion: 2, createdAfterRequest: false,
  reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...extra,
});

describe('Desk resolvers', () => {
  it('listItems: guarded summaries, sorted by title, with ambiguity and unresolved state; no text or spans', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await upsertItem(kvs, item(c.id, '20', { title: 'Beta', spans: [{ start: 0, end: 6, type: 'subject_ambiguous' }], overrides: [{ start: 0, end: 6, action: 'reveal' }] }));
    await upsertItem(kvs, item(c.id, '10', { title: 'Alpha', decision: 'withhold', withholdReason: 'legal privilege', needsManualReview: true, manualReviewReason: 'matched by search, no highlight found', snapshotKeys: ['snap:x:10:0'], specialHints: ['health'] }));
    // a chunked item: spans live in chunk keys, ambiguity must still be reported
    await upsertItem(kvs, item(c.id, '30', { title: 'Gamma', spans: [], spanChunks: 1 }));
    await writeSpanChunks(kvs, c.id, '30', [{ start: 1, end: 4, type: 'subject_ambiguous' }]);

    const out = await h.listItems(req({ caseId: c.id }));
    expect(out.map((i) => i.contentId)).toEqual(['10', '20', '30']);
    expect(out[0]).toMatchObject({ title: 'Alpha', decision: 'withhold', withholdReason: 'legal privilege', unresolved: 'matched by search, no highlight found', held: true, specialHints: ['health'], ambiguous: false });
    expect(out[1]).toMatchObject({ title: 'Beta', ambiguous: true, ambiguousConfirmed: false, overrideCount: 1, held: false, pinnedVersion: 2, reasons: ['mentioned'] });
    expect(out[1]!.unresolved).toBeUndefined();
    expect(out[2]).toMatchObject({ ambiguous: true });
    for (const s of out) { expect(s).not.toHaveProperty('spans'); expect(s).not.toHaveProperty('overrides'); expect(s).not.toHaveProperty('snapshotKeys'); }
  });

  it('listItems: case checks (missing, deleting) and guard', async () => {
    const { kvs, h } = await setup();
    await expect(h.listItems(req({ caseId: 'nope' }))).rejects.toThrow(/not found/i);
    await expect(h.listItems(req({}))).rejects.toThrow(/caseId/);
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, deleting: true });
    await expect(h.listItems(req({ caseId: c.id }))).rejects.toBeInstanceOf(CaseBeingDeleted);
    const denied = await setup(false);
    await expect(denied.raw.listItems(req({ caseId: c.id }))).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
  });

  it('getCase: the case, its deadline, the withhold reasons for its regime, hold alert counts and pack staleness', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01', regime: 'EU' }));
    let d = await h.getCase(req({ caseId: c.id }));
    expect(d.case.id).toBe(c.id);
    expect(d.deadline.dueOn).toBe('2027-01-01');
    expect(d.withholdReasons).toContain('member-state exemption');
    expect(d.hold).toEqual({ events: 0, gone: 0 });
    expect(d.packStale).toBe(false);
    await addHoldEvent(kvs, { caseId: c.id, id: '10-v3-edited', contentId: '10', fromVersion: 2, toVersion: 3, at: '2026-12-05T00:00:00.000Z', kind: 'edited', snapshotted: true });
    await addHoldEvent(kvs, { caseId: c.id, id: '11-trashed-2', contentId: '11', fromVersion: 2, at: '2026-12-06T00:00:00.000Z', kind: 'trashed', snapshotted: true });
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'pack-built', packBuiltAt: '2026-12-07T00:00:00.000Z', packPageId: '77' });
    await markPackStale(kvs, c.id, '2026-12-08T00:00:00.000Z');
    d = await h.getCase(req({ caseId: c.id }));
    expect(d.hold).toEqual({ events: 2, gone: 1 });
    expect(d.packStale).toBe(true);
    await expect(h.getCase(req({ caseId: 'nope' }))).rejects.toThrow(/not found/i);
  });

  it('listCases: adds the due date and hold alert counts for the case list', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01', regime: 'UK' }));
    await addHoldEvent(kvs, { caseId: c.id, id: '10-deleted', contentId: '10', fromVersion: 2, at: '2026-12-05T00:00:00.000Z', kind: 'deleted', snapshotted: false });
    const [row] = await h.listCases(req({}));
    expect(row).toMatchObject({ id: c.id, subjectName: 'Jordan Rivers', dueOn: '2027-01-01', finalDueOn: '2027-01-01', holdEvents: 1, holdGone: 1 });
  });

  it('listHoldEvents and listSearchRuns return the case records; both guarded', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await addHoldEvent(kvs, { caseId: c.id, id: '10-v3-edited', contentId: '10', fromVersion: 2, toVersion: 3, at: '2026-12-05T00:00:00.000Z', kind: 'edited', snapshotted: true });
    await addSearchRun(kvs, { caseId: c.id, at: '2026-12-02T00:00:00.000Z', byAccountId: 'u1', queries: [{ cql: 'mention = "x"', hits: 2 }], newItems: 2, coverage: { searchedSpaces: ['HR'], gapSpaces: ['SECRET'], outOfScope: [] } });
    expect((await h.listHoldEvents(req({ caseId: c.id }))).map((e) => e.id)).toEqual(['10-v3-edited']);
    expect((await h.listSearchRuns(req({ caseId: c.id })))[0]!.coverage.gapSpaces).toEqual(['SECRET']);
    const denied = await setup(false);
    await expect(denied.raw.listHoldEvents(req({ caseId: c.id }))).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
    await expect(denied.raw.listSearchRuns(req({ caseId: c.id }))).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
  });

  it('checkDriftPage: reads as the user (reader "user"), pages on the cursor, reports notVisible without persisting it', async () => {
    const reads: string[] = [];
    const a: ConfluenceWriteApi = {
      ...api,
      getBody: async (ref) => {
        reads.push(ref.contentId);
        if (ref.contentId === '11') throw new ConfluenceError(404, 'nope');
        return { adf: { type: 'doc', content: [] }, version: 2, status: 'current' };
      },
    };
    const { kvs, h } = await setup(true, a);
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    for (const id of ['10', '11', '12']) await upsertItem(kvs, item(c.id, id));
    const p1 = await h.checkDriftPage(req({ caseId: c.id, max: 2 }));
    expect(p1.notVisible).toEqual(['11']);
    expect(p1.next).toBe('11');
    const p2 = await h.checkDriftPage(req({ caseId: c.id, cursor: p1.next, max: 2 }));
    expect(p2.next).toBeUndefined();
    expect(reads).toContain('12');
    // a user-reader 404 persists nothing
    expect(await kvs.listByPrefix(`hold:${c.id}:`)).toEqual([]);
    expect((await kvs.get<Item>(`item:${c.id}:11`))!.unavailable).toBeUndefined();
    await expect(h.checkDriftPage(req({ caseId: c.id, cursor: 5 }))).rejects.toThrow(/cursor/);
  });

  it('getPackStatus: no pack, a live pack page (with its link), a missing page, and staleness', async () => {
    let missing = false;
    const a: ConfluenceWriteApi = { ...api, getPage: async (id) => { if (missing) throw new ConfluenceError(404, 'gone'); return api.getPage(id); } };
    const { kvs, h } = await setup(true, a);
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    expect(await h.getPackStatus(req({ caseId: c.id }))).toEqual({ built: false, stale: false });
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'pack-built', packBuiltAt: '2026-12-07T00:00:00.000Z', packPageId: '77' });
    expect(await h.getPackStatus(req({ caseId: c.id }))).toEqual({ built: true, packBuiltAt: '2026-12-07T00:00:00.000Z', stale: false, page: { id: '77', url: 'https://x/wiki/spaces/HR/pages/77' } });
    await markPackStale(kvs, c.id, '2026-12-08T00:00:00.000Z');
    missing = true;
    expect(await h.getPackStatus(req({ caseId: c.id }))).toMatchObject({ built: true, stale: true, pageMissing: true });
  });

  it('listSpaces: the spaces the caller can see, sorted, personal spaces last', async () => {
    const { h } = await setup();
    expect(await h.listSpaces(req({}))).toEqual([{ key: 'ENG', name: 'ENG' }, { key: 'HR', name: 'HR' }, { key: '~712020:abc', name: '~712020:abc' }]);
  });

  it('setSubject: validates, audits as the caller, and marks a built pack stale', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'pack-built', packBuiltAt: '2026-12-07T00:00:00.000Z' });
    const next = await h.setSubject(req({ caseId: c.id, subject: { ...subject, aliases: ['JR'] } }, 'rev-1'));
    expect(next.subject.aliases).toEqual(['JR']);
    expect(next.status).toBe('reviewing');
    const audit = await kvs.listByPrefix<{ who: string; what: string }>(`audit:${c.id}:`);
    expect(audit.map((x) => [x.value.who, x.value.what])).toEqual([['rev-1', 'subject']]);
    expect((await h.getCase(req({ caseId: c.id }))).packStale).toBe(true);
    await expect(h.setSubject(req({ caseId: c.id, subject: { ...subject, firstName: 'Two words' } }))).rejects.toThrow(/first name/i);
    await expect(h.setSubject(req({ caseId: c.id, subject: { ...subject, fullNames: [] } }))).rejects.toThrow(/full name/i);
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'closed' });
    await expect(h.setSubject(req({ caseId: c.id, subject }))).rejects.toThrow(/closed/);
  });

  it('addKnownPeople: adds names as the caller (audited); getCase lists them; the subject\'s own name is refused', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    expect((await h.getCase(req({ caseId: c.id }))).extraPeople).toEqual([]);
    expect(await h.addKnownPeople(req({ caseId: c.id, names: ['Sam Patel', 'Priya Nair'] }, 'rev-1'))).toEqual({ added: ['Sam Patel', 'Priya Nair'], people: ['Sam Patel', 'Priya Nair'] });
    expect((await h.getCase(req({ caseId: c.id }))).extraPeople).toEqual(['Sam Patel', 'Priya Nair']);
    const audit = await kvs.listByPrefix<{ who: string; what: string }>(`audit:${c.id}:`);
    expect(audit.map((x) => [x.value.who, x.value.what])).toEqual([['rev-1', 'known people added']]);
    await expect(h.addKnownPeople(req({ caseId: c.id, names: [subject.fullNames[0]] }))).rejects.toThrow(/requester's own/);
    await expect(h.addKnownPeople(req({ caseId: c.id, names: 'Sam Patel' }))).rejects.toThrow(/list/);
  });

  it('setSubject keeps matchMentionsByName (the sample case) when the edit has no accountId; drops it when one is given', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    const stored = (await getCase(kvs, c.id))!;
    await kvs.set(`case:${c.id}`, { ...stored, subject: { ...stored.subject, matchMentionsByName: true } });
    const a = await h.setSubject(req({ caseId: c.id, subject: { ...subject, aliases: ['JR'] } }));
    expect(a.subject.matchMentionsByName).toBe(true);
    const b = await h.setSubject(req({ caseId: c.id, subject: { ...subject, accountId: '712020:real' } }));
    expect(b.subject.accountId).toBe('712020:real');
    expect(b.subject.matchMentionsByName).toBeFalsy();
  });

  it('buildPack returns the blockers as a typed result (not a thrown message)', async () => {
    const { kvs, h } = await setup();
    const c = await ok(h.createCase(req({ subject, receivedOn: '2026-12-01' })));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'reviewing' });
    await saveKnownPeople(kvs, c.id, []);
    await upsertItem(kvs, item(c.id, '10', { title: 'Undecided page' }));
    let p = await ok(h.buildPack(req({ caseId: c.id, spaceKey: 'HR' })));
    for (let i = 0; !p.done && 'cursor' in p && i < 10; i++) p = await ok(h.buildPack(req({ caseId: c.id, spaceKey: 'HR', cursor: p.cursor })));
    expect(p).toEqual({ done: false, blocked: { blockers: ['Still need a decision: Undecided page'] } });
  });

  it('buildPack returns pageMissing when the stored pack page is gone and no space was given', async () => {
    const a: ConfluenceWriteApi = { ...api, getPage: async () => { throw new ConfluenceError(404, 'gone'); } };
    const { kvs, h } = await setup(true, a);
    const c = await ok(h.createCase(req({ subject, receivedOn: '2026-12-01' })));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'pack-built', packPageId: '77', packBuiltAt: '2026-12-07T00:00:00.000Z' });
    await saveKnownPeople(kvs, c.id, []);
    await upsertItem(kvs, item(c.id, '10', { decision: 'withhold', withholdReason: 'legal privilege' }));
    let p = await ok(h.buildPack(req({ caseId: c.id })));
    for (let i = 0; !p.done && 'cursor' in p && i < 10; i++) p = await ok(h.buildPack(req({ caseId: c.id, cursor: p.cursor })));
    expect(p).toEqual({ done: false, pageMissing: true });
  });

  it('every Desk resolver is guarded', async () => {
    const { raw: h } = await setup(false);
    for (const fn of [h.listItems, h.getCase, h.listHoldEvents, h.listSearchRuns, h.checkDriftPage, h.getPackStatus, h.listSpaces, h.setSubject]) {
      await expect(fn(req({ caseId: 'x', subject }) as never)).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
    }
  });
});

describe('case-team group from the DD_CASE_TEAM_GROUP env var', () => {
  const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
  afterEach(() => { delete env.DD_CASE_TEAM_GROUP; });

  it('is used only when Settings has no group; a stored group always wins', async () => {
    const kvs = memoryKvs();
    expect((await getSettings(kvs)).caseTeamGroup).toBeUndefined();
    env.DD_CASE_TEAM_GROUP = '  env-group  ';
    expect((await getSettings(kvs)).caseTeamGroup).toBe('env-group');
    await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'stored-group' });
    expect((await getSettings(kvs)).caseTeamGroup).toBe('stored-group');
  });

  it('a blank variable configures nothing, so the guard still fails closed', async () => {
    env.DD_CASE_TEAM_GROUP = '   ';
    const kvs = memoryKvs();
    const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => true) });
    const h = makeHandlers({ guardedResolver: guards.guardedResolver, kvs, api: () => api });
    await expect(h.listCases(req({}))).resolves.toMatchObject({ error: { code: 'NO_CASE_TEAM_GROUP' } });
  });

  describe('closeCase', () => {
    it('closes today (UTC), audits it, and reports the retention period', async () => {
      const { kvs, h } = await setup();
      const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
      const r = await h.closeCase(req({ caseId: c.id }));
      expect(r).toMatchObject({ closed: true, retentionDays: 30 });
      const stored = (await getCase(kvs, c.id))!;
      expect(stored.status).toBe('closed');
      expect(stored.closedOn).toBe(new Date().toISOString().slice(0, 10));
      expect((await listAudit(kvs, c.id)).map((a) => a.what)).toContain('closed');
      expect((await h.getCase(req({ caseId: c.id }))).retentionDays).toBe(30);
    });
    it('refuses (typed) when already closed or a pack build is in progress', async () => {
      const { kvs, h } = await setup();
      const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
      await kvs.set(`packrun:${c.id}:cur`, { runId: 'r', by: 'u1', driftDone: false, startedAt: Date.now(), checked: 0, notVisible: [] });
      expect(await h.closeCase(req({ caseId: c.id }))).toMatchObject({ closed: false, refused: 'PACK_BUILD_IN_PROGRESS' });
      expect((await getCase(kvs, c.id))!.status).toBe('open');
      await kvs.set(`packrun:${c.id}:cur`, { runId: 'r', by: 'u1', driftDone: false, startedAt: Date.now() - 3_600_000, checked: 0, notVisible: [] });
      expect(await h.closeCase(req({ caseId: c.id }))).toMatchObject({ closed: true }); // an expired run does not block
      expect(await h.closeCase(req({ caseId: c.id }))).toMatchObject({ closed: false, refused: 'ALREADY_CLOSED' });
    });
    it('sees a pack build that finishes in one call, and a stale build or search cannot reopen the case', async () => {
      const { kvs, h } = await setup();
      const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
      // buildPack with no items runs the drift phase and the build in one call; close from inside it (via the api)
      let seen: unknown;
      const slowApi = { ...api, getBody: async () => { seen ??= await h.closeCase(req({ caseId: c.id })); return { adf: { type: 'doc', content: [] }, version: 1 }; } };
      await upsertItem(kvs, item(c.id, '10'));
      const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => true) });
      const h2 = strict(makeHandlers({ guardedResolver: guards.guardedResolver, kvs, api: () => slowApi }));
      await h2.buildPack(req({ caseId: c.id, spaceKey: 'HR' })).catch(() => undefined);
      expect(seen).toMatchObject({ closed: false, refused: 'PACK_BUILD_IN_PROGRESS' });
      expect(await kvs.get(`packrun:${c.id}:cur`)).toBeUndefined(); // cleaned up afterwards
    });
    it('is guarded and checks the case', async () => {
      const { h } = await setup();
      await expect(h.closeCase(req({ caseId: 'nope' }))).rejects.toThrow(/not found/i);
      await expect(h.closeCase(req({}))).rejects.toThrow(/caseId/);
      const denied = await setup(false);
      await expect(denied.raw.closeCase(req({ caseId: 'x' }))).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
    });
  });
});
