import { describe, it, expect, vi } from 'vitest';
import { makeHandlers } from '../../src/resolvers/handlers';
import { makeGuards } from '../../src/guarded';

import { memoryKvs } from '../store/memoryKvs';
import { strict } from './ok';
import { getSettings, saveSettings } from '../../src/store/settings';
import { getCase, CaseBeingDeleted } from '../../src/store/cases';
import type { ConfluenceWriteApi } from '../../src/confluenceApi';
import { upsertItem } from '../../src/store/items';
import { saveKnownPeople } from '../../src/store/people';

const written: string[] = [];
const lastRestriction = new Map<string, { userIds: string[]; groupIds: string[] }>();
const emptyApi: ConfluenceWriteApi = {
  search: async () => ({ results: [] }),
  getBody: async () => ({ adf: { type: 'doc', content: [] }, version: 1 }),
  versionsAt: async () => [{ number: 1, when: '2026-11-01T00:00:00.000Z' }],
  canRead: async () => 'ok',
  listSpacesAsUser: async () => ['ENG'],
  listSpacesAsApp: async () => ['ENG'],
  getSpace: async () => ({ id: '1', base: 'https://x/wiki' }),
  findPage: async () => '2',
  getPage: async (id) => ({ id, title: 't', version: 1 }),
  createPage: async (p) => { written.push(`create ${p.title}`); return { id: '3', title: p.title, version: 1 }; },
  updatePage: async (p) => { written.push(`update ${p.id}`); return { id: p.id, title: p.title, version: p.version }; },
  setRestrictions: async (id, r) => { written.push(`restrict ${id} ${r.userIds.join(',')}`); lastRestriction.set(id, r); },
  getRestrictions: async (id) => { const r = lastRestriction.get(id)!; return { read: r, update: r }; },
  deletePage: async () => {},
};

async function setup(member = true, api: ConfluenceWriteApi = emptyApi) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid', defaultRegime: 'EU', discloseStaffNamesDefault: false });
  const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => member) });
  const raw = makeHandlers({ guardedResolver: guards.guardedResolver, kvs, api: () => api });
  return { kvs, h: strict(raw), raw };
}
const req = <P>(payload: P, accountId = 'u1') => ({ payload, context: { accountId } });
const subject = { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' };

describe('resolver handlers', () => {
  it('createCase: owner is the caller (not the payload); defaults from settings; validates input', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01', ownerAccountId: 'attacker' }));
    expect(c.ownerAccountId).toBe('u1');
    expect(c.regime).toBe('EU');
    expect(c.policy).toEqual({ discloseStaffNames: false });
    expect(c.status).toBe('open');
    expect((await getCase(kvs, c.id))!.subject.fullNames).toEqual(['Jordan Rivers']);
    await expect(h.createCase(req({ subject: { ...subject, firstName: 'Jordan Rivers' }, receivedOn: '2026-12-01' }))).rejects.toThrow(/first name/i);
    await expect(h.createCase(req({ subject, receivedOn: '1/12/2026' }))).rejects.toThrow(/receivedOn/);
    await expect(h.createCase(req({ subject: { ...subject, fullNames: [] }, receivedOn: '2026-12-01' }))).rejects.toThrow(/full name/i);
    await expect(h.createCase(req({ subject, receivedOn: '2026-12-01', regime: 'US' }))).rejects.toThrow(/regime/);
  });

  it('createCase on fresh settings (only a group saved) redacts staff names by default', async () => {
    const kvs = memoryKvs();
    await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid' });
    const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => true) });
    const h = strict(makeHandlers({ guardedResolver: guards.guardedResolver, kvs, api: () => emptyApi }));
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    expect(c.policy).toEqual({ discloseStaffNames: false });
  });

  it('listCases returns summaries; runSearch runs as the caller and finishes', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01', regime: 'UK' }));
    expect(await h.listCases(req({}))).toEqual([{ id: c.id, status: 'open', regime: 'UK', receivedOn: '2026-12-01', subjectName: 'Jordan Rivers', ownerAccountId: 'u1', createdAt: c.createdAt, dueOn: '2027-01-01', finalDueOn: '2027-01-01', holdEvents: 0, holdGone: 0 }]);
    let p = await h.runSearch(req({ caseId: c.id }, 'u2'));
    while (!p.done) p = await h.runSearch(req({ caseId: c.id, cursor: p.cursor }, 'u2'));
    if (p.done) expect(p.run.byAccountId).toBe('u2');
    expect((await getCase(kvs, c.id))!.status).toBe('reviewing');
  });

  it('runSearch refuses a case being deleted', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, deleting: true });
    await expect(h.runSearch(req({ caseId: c.id }))).rejects.toBeInstanceOf(CaseBeingDeleted);
  });

  it('every handler is guarded', async () => {
    const { raw: h } = await setup(false);
    for (const fn of [h.createCase, h.listCases, h.runSearch, h.getItemView, h.decide, h.setOverride, h.confirmSubject, h.setPolicy, h.setPause, h.setExtended, h.listProposals, h.resolveProposal]) {
      await expect(fn(req({ subject, receivedOn: '2026-12-01', caseId: 'x' }) as never)).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
    }
  });

  it('review resolvers use context.accountId as the actor and getActiveCase', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await kvs.set(`item:${c.id}:100`, { caseId: c.id, contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 1, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [] });
    await h.decide(req({ caseId: c.id, contentId: '100', decision: 'withhold', reason: 'negotiations', who: 'attacker' }, 'reviewer-1'));
    const audit = await kvs.listByPrefix<{ who: string }>(`audit:${c.id}:`);
    expect(audit.map((a) => a.value.who)).toEqual(['reviewer-1']);
    await expect(h.decide(req({ caseId: c.id, contentId: '100', decision: 'maybe' }))).rejects.toThrow(/decision/);
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, deleting: true });
    await expect(h.decide(req({ caseId: c.id, contentId: '100', decision: 'withhold', reason: 'negotiations' }))).rejects.toBeInstanceOf(CaseBeingDeleted);
  });

  it('accepting an alias proposal runs a search for that alias only', async () => {
    const queries: string[] = [];
    const api: ConfluenceWriteApi = { ...emptyApi, search: async (cql) => { queries.push(cql); return { results: [] }; } };
    const { kvs, h } = await setup(true, api);
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    const { addProposal } = await import('../../src/store/proposals');
    const p = await addProposal(kvs, { caseId: c.id, kind: 'alias', payload: { alias: 'the new QA lead' }, byAccountId: 'rovo', at: '2026-12-02T00:00:00.000Z' });
    const out = await h.resolveProposal(req({ caseId: c.id, proposalId: p.id, accept: true }));
    let prog = out.search!;
    while (!prog.done) prog = await h.runSearch(req({ caseId: c.id, cursor: prog.cursor }));
    expect(queries).toHaveLength(1);
    // the leading article is dropped from the CQL phrase only (stop word in the index)
    expect(queries[0]).toContain('\\"new QA lead\\"');
    expect(queries[0]).not.toContain('the new QA lead');
    expect(queries[0]).not.toContain('Jordan');
    expect((await getCase(kvs, c.id))!.subject.aliases).toEqual(['the new QA lead']);
    // rejecting starts no search
    const q = await addProposal(kvs, { caseId: c.id, kind: 'alias', payload: { alias: 'JR' }, byAccountId: 'rovo', at: '2026-12-02T00:00:01.000Z' });
    expect(await h.resolveProposal(req({ caseId: c.id, proposalId: q.id, accept: false }))).toEqual({});
    expect(queries).toHaveLength(1);
  });

  it('buildPack: guarded, builds as the caller (never the payload), validates input', async () => {
    const { kvs, h } = await setup();
    const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
    await kvs.set(`case:${c.id}`, { ...(await getCase(kvs, c.id))!, status: 'reviewing' });
    await saveKnownPeople(kvs, c.id, []);
    await upsertItem(kvs, { caseId: c.id, contentId: '10', type: 'page', spaceKey: 'ENG', title: 'T', pinnedVersion: 1, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'withhold', withholdReason: 'legal privilege', ambiguousConfirmed: false, specialHints: [] });
    await expect(h.buildPack(req({ caseId: c.id, spaceKey: 5 }))).rejects.toThrow(/spaceKey/);
    await expect(h.buildPack(req({ caseId: c.id, cursor: 5 }))).rejects.toThrow(/cursor/);
    await expect(h.buildPack(req({ caseId: 'nope', spaceKey: 'ENG' }))).rejects.toThrow(/not found/);
    written.length = 0;
    let p = await h.buildPack(req({ caseId: c.id, spaceKey: 'ENG', who: 'attacker' }, 'u7'));
    for (let i = 0; !p.done && 'cursor' in p && i < 10; i++) p = await h.buildPack(req({ caseId: c.id, spaceKey: 'ENG', cursor: p.cursor }, 'u7'));
    expect(p.done).toBe(true);
    expect(written).toContain('restrict 3 u7');
    expect((await getCase(kvs, c.id))!.status).toBe('pack-built');
    const denied = await setup(false);
    await expect(denied.raw.buildPack(req({ caseId: c.id, spaceKey: 'ENG' }))).resolves.toMatchObject({ error: { code: 'NOT_A_MEMBER' } });
  });

  describe('listProposals: per-user visibility of Rovo evidence', () => {
    async function withProposals() {
      const access = new Map<string, 'ok' | 'notFound' | 'forbidden' | 'throw'>();
      const api: ConfluenceWriteApi = { ...emptyApi, canRead: async (ref) => { const a = access.get(ref.contentId) ?? 'ok'; if (a === 'throw') throw new Error('probe failed'); return a; } };
      const { kvs, h } = await setup(true, api);
      const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
      const item = (contentId: string) => ({ caseId: c.id, contentId, type: 'page' as const, spaceKey: 'HR', title: `T${contentId}`, pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned' as const], spans: [], overrides: [], decision: 'unreviewed' as const, ambiguousConfirmed: false, specialHints: [] });
      for (const id of ['100', '101', '102']) await upsertItem(kvs, item(id));
      const { addProposal } = await import('../../src/store/proposals');
      const at = '2026-12-02T00:00:00.000Z';
      const restricted = await addProposal(kvs, { caseId: c.id, kind: 'exemption', itemId: '100', payload: { exemptionType: 'legal privilege', quote: 'secret advice', rationale: 'counsel wrote it' }, byAccountId: 'u1', at });
      const open = await addProposal(kvs, { caseId: c.id, kind: 'not-subject', itemId: '101', payload: { quote: 'Jordan Lee', rationale: 'other Jordan' }, byAccountId: 'u1', at });
      const gone = await addProposal(kvs, { caseId: c.id, kind: 'not-subject', itemId: '102', payload: { quote: 'old text', rationale: 'r' }, byAccountId: 'u1', at });
      const alias = await addProposal(kvs, { caseId: c.id, kind: 'alias', payload: { alias: 'JR', rationale: 'from the restricted page: secret advice' }, byAccountId: 'u1', at });
      const letter = await addProposal(kvs, { caseId: c.id, kind: 'cover-letter', payload: { text: 'Dear [name]' }, byAccountId: 'u1', at });
      return { kvs, h, c, access, restricted, open, gone, alias, letter };
    }
    const byId = <T extends { id: string }>(xs: T[], id: string) => xs.find((x) => x.id === id)!;

    it('shows evidence to a member who can read the item, hides quote and rationale from one who cannot', async () => {
      const { h, c, access, restricted, open, alias, letter } = await withProposals();
      const asU1 = await h.listProposals(req({ caseId: c.id }, 'u1'));
      expect(byId(asU1, restricted.id).payload).toEqual(restricted.payload);
      expect(byId(asU1, alias.id).payload.rationale).toBe(alias.payload.rationale); // the proposer sees the alias reasoning
      access.set('100', 'forbidden');
      const asU2 = await h.listProposals(req({ caseId: c.id }, 'u2'));
      const r = byId(asU2, restricted.id);
      expect(r.payload).toEqual({ exemptionType: 'legal privilege' });
      expect(r.evidenceHidden).toMatch(/not visible to you/i);
      expect(JSON.stringify(asU2)).not.toContain('secret advice');
      expect(byId(asU2, open.id).payload).toEqual(open.payload);
      expect(byId(asU2, open.id).evidenceHidden).toBeUndefined();
      // alias reasoning may quote any item the proposer could read: only the proposer sees it
      expect(byId(asU2, alias.id).payload).toEqual({ alias: 'JR' });
      expect(byId(asU2, alias.id).evidenceHidden).toMatch(/asked Rovo/i);
      expect(byId(asU2, letter.id).payload).toEqual(letter.payload);
    });

    it('follows the snapshot rules: 404 shows evidence only for a gone item with a snapshot; a failed probe hides it', async () => {
      const { kvs, h, c, access, gone, restricted } = await withProposals();
      access.set('102', 'notFound');
      expect(byId(await h.listProposals(req({ caseId: c.id }, 'u2')), gone.id).evidenceHidden).toBeDefined();
      const { addHoldEvent } = await import('../../src/store/holdEvents');
      const { patchItemHold } = await import('../../src/store/items');
      await addHoldEvent(kvs, { caseId: c.id, contentId: '102', fromVersion: 2, at: '2026-12-03T00:00:00.000Z', kind: 'trashed', snapshotted: true });
      await patchItemHold(kvs, c.id, '102', { snapshotKeys: [`snap:${c.id}:102:0`] });
      expect(byId(await h.listProposals(req({ caseId: c.id }, 'u2')), gone.id).evidenceHidden).toBeUndefined();
      access.set('100', 'throw');
      expect(byId(await h.listProposals(req({ caseId: c.id }, 'u2')), restricted.id).evidenceHidden).toBeDefined();
    });

    it('probes each item once per call', async () => {
      const probes: string[] = [];
      const api: ConfluenceWriteApi = { ...emptyApi, canRead: async (ref) => { probes.push(ref.contentId); return 'ok'; } };
      const { kvs, h } = await setup(true, api);
      const c = await h.createCase(req({ subject, receivedOn: '2026-12-01' }));
      await upsertItem(kvs, { caseId: c.id, contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [] });
      const { addProposal } = await import('../../src/store/proposals');
      for (const t of ['legal privilege', 'negotiations']) await addProposal(kvs, { caseId: c.id, kind: 'exemption', itemId: '100', payload: { exemptionType: t, quote: 'q', rationale: 'r' }, byAccountId: 'u1', at: '2026-12-02T00:00:00.000Z' });
      await h.listProposals(req({ caseId: c.id }));
      expect(probes).toEqual(['100']);
    });

    it('a member who cannot read the item cannot accept its proposal (rejecting is allowed)', async () => {
      const { h, c, access, restricted, open } = await withProposals();
      access.set('100', 'forbidden');
      await expect(h.resolveProposal(req({ caseId: c.id, proposalId: restricted.id, accept: true }, 'u2'))).rejects.toThrow(/cannot open/i);
      expect(byId(await h.listProposals(req({ caseId: c.id }, 'u2')), restricted.id).status).toBe('pending');
      expect(await h.resolveProposal(req({ caseId: c.id, proposalId: open.id, accept: true }, 'u2'))).toEqual({});
      expect(await h.resolveProposal(req({ caseId: c.id, proposalId: restricted.id, accept: false }, 'u2'))).toEqual({});
    });
  });
});
