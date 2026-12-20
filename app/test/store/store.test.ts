import { describe, it, expect } from 'vitest';
import { memoryKvs } from './memoryKvs';
import { createCase, getCase, getActiveCase, updateCase, listCases, listCasesIncludingDeleting, deleteCaseData, CaseBeingDeleted, CaseClosed } from '../../src/store/cases';
import { upsertItem, getItem, listItems, saveItem } from '../../src/store/items';
import { addSearchRun, listSearchRuns } from '../../src/store/searchRuns';
import { addHoldEvent, listHoldEvents } from '../../src/store/holdEvents';
import { addProposal, listProposals, setProposalStatus } from '../../src/store/proposals';
import { addAudit, listAudit } from '../../src/store/audit';
import { snapKey } from '../../src/store/keys';
import { getSettings, saveSettings } from '../../src/store/settings';
import type { Item } from '../../src/store/types';

const base = { ownerAccountId: 'acc-1', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: [], ids: [], firstName: 'Jordan' }, regime: 'UK' as const, receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: true } };
const item = (over: Partial<Item> = {}): Item => ({ caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 3, createdAfterRequest: false, reasons: ['mentioned'], spans: [{ start: 0, end: 3, type: 'subject' }], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...over });

describe('cases', () => {
  it('creates, gets, updates and lists', async () => {
    const kvs = memoryKvs();
    const c = await createCase(kvs, { ...base, id: 'c1' });
    expect(c.status).toBe('open');
    expect(await getCase(kvs, 'c1')).toEqual(c);
    const u = await updateCase(kvs, 'c1', { status: 'searching', id: 'evil' } as never);
    expect(u.status).toBe('searching');
    expect(u.id).toBe('c1');
    expect((await listCases(kvs)).map((x) => x.id)).toEqual(['c1']);
  });
  it('rejects a bad firstName on create and update', async () => {
    const kvs = memoryKvs();
    for (const bad of ['Jo OR space = X', 'Jo"', 'Jo rdan', '1Jordan', '-Jo', 'Jo)', '']) {
      if (bad === '') continue;
      await expect(createCase(kvs, { ...base, subject: { ...base.subject, firstName: bad } })).rejects.toThrow(/first name/i);
    }
    await createCase(kvs, { ...base, id: 'c1' });
    await expect(updateCase(kvs, 'c1', { subject: { ...base.subject, firstName: 'a b' } })).rejects.toThrow(/first name/i);
    for (const ok of ["O'Brien", 'Anne-Marie', 'Zoë', 'José']) {
      await createCase(kvs, { ...base, subject: { ...base.subject, firstName: ok } });
    }
  });
  it('rejects ids containing a colon', async () => {
    await expect(createCase(memoryKvs(), { ...base, id: 'a:b' })).rejects.toThrow();
  });
});

describe('items', () => {
  it('upsert merges reasons as a set union and keeps everything else', async () => {
    const kvs = memoryKvs();
    const first = await upsertItem(kvs, item({ decision: 'disclose', overrides: [{ start: 0, end: 1, action: 'reveal' }] }));
    expect(first.created).toBe(true);
    const again = await upsertItem(kvs, item({ reasons: ['mentioned', 'author', 'text:Jordan Rivers'], pinnedVersion: 9, decision: 'withhold', overrides: [], spans: [], title: 'new' }));
    expect(again.created).toBe(false);
    const got = await getItem(kvs, 'c1', '100');
    expect(got?.reasons.sort()).toEqual(['author', 'mentioned', 'text:Jordan Rivers']);
    expect(got?.pinnedVersion).toBe(3);
    expect(got?.decision).toBe('disclose');
    expect(got?.overrides).toHaveLength(1);
    expect(got?.spans).toHaveLength(1);
    expect(got?.title).toBe('T');
    expect(await listItems(kvs, 'c1')).toHaveLength(1);
  });
  it('listItems is scoped to the case and saveItem needs an existing item', async () => {
    const kvs = memoryKvs();
    await upsertItem(kvs, item());
    await upsertItem(kvs, item({ caseId: 'c10' }));
    expect(await listItems(kvs, 'c1')).toHaveLength(1);
    await expect(saveItem(kvs, item({ contentId: '999' }))).rejects.toThrow();
    await saveItem(kvs, { ...item(), decision: 'withhold' });
    expect((await getItem(kvs, 'c1', '100'))?.decision).toBe('withhold');
  });
});

describe('runs, holds, proposals, audit, settings', () => {
  it('stores and lists each in order', async () => {
    const kvs = memoryKvs();
    const run = { caseId: 'c1', at: '2026-12-02T10:00:00.000Z', byAccountId: 'a', queries: [], newItems: 0, coverage: { searchedSpaces: [], gapSpaces: [], outOfScope: [] } };
    await addSearchRun(kvs, run); await addSearchRun(kvs, { ...run, at: '2026-12-03T10:00:00.000Z' });
    expect((await listSearchRuns(kvs, 'c1')).map((r) => r.at)).toEqual([run.at, '2026-12-03T10:00:00.000Z']);
    await addHoldEvent(kvs, { caseId: 'c1', contentId: '1', fromVersion: 1, at: '2026-12-02T10:00:00.000Z', kind: 'edited', snapshotted: true });
    expect(await listHoldEvents(kvs, 'c1')).toHaveLength(1);
    const p = await addProposal(kvs, { caseId: 'c1', kind: 'alias', payload: { alias: 'JR' }, byAccountId: 'a', at: run.at });
    expect(p.status).toBe('pending');
    expect((await setProposalStatus(kvs, 'c1', p.id, 'accepted')).status).toBe('accepted');
    expect((await listProposals(kvs, 'c1'))[0]?.status).toBe('accepted');
    await expect(setProposalStatus(kvs, 'c1', 'nope', 'rejected')).rejects.toThrow();
    const at = '2026-12-02T10:00:00.000Z';
    await addAudit(kvs, { caseId: 'c1', at, who: 'a', what: 'one' });
    await addAudit(kvs, { caseId: 'c1', at, who: 'a', what: 'two' });
    expect((await listAudit(kvs, 'c1')).map((a) => a.what)).toEqual(['one', 'two']);
  });
  it('settings default, save, and reject a bad idPattern', async () => {
    const kvs = memoryKvs();
    const d = await getSettings(kvs);
    expect(d.caseTeamGroup).toBeUndefined();
    expect(d.discloseStaffNamesDefault).toBe(false); // staff names are redacted by default
    await saveSettings(kvs, { ...d, caseTeamGroup: 'gid-1', idPatterns: ['E-\\d{5}'] });
    expect((await getSettings(kvs)).caseTeamGroup).toBe('gid-1');
    await expect(saveSettings(kvs, { ...d, idPatterns: ['(['] })).rejects.toThrow();
  });
});

describe('deleteCaseData', () => {
  it('removes every key of that case, snapshots included, and nothing else', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...base, id: 'c1' });
    await createCase(kvs, { ...base, id: 'c10' });
    await upsertItem(kvs, item());
    await upsertItem(kvs, item({ caseId: 'c10' }));
    await addAudit(kvs, { caseId: 'c1', at: 'x', who: 'a', what: 'w' });
    await addHoldEvent(kvs, { caseId: 'c1', contentId: '1', fromVersion: 1, at: 'x', kind: 'edited', snapshotted: true });
    await addProposal(kvs, { caseId: 'c1', kind: 'alias', payload: {}, byAccountId: 'a', at: 'x' });
    await addSearchRun(kvs, { caseId: 'c1', at: 'x', byAccountId: 'a', queries: [], newItems: 0, coverage: { searchedSpaces: [], gapSpaces: [], outOfScope: [] } });
    await kvs.set('snap:c1:100:1', { text: 'secret' });
    await kvs.set('snap:c10:100:1', { text: 'other' });
    await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'g' });
    await deleteCaseData(kvs, 'c1');
    expect([...kvs.data.keys()].filter((k) => k.includes(':c1:') || k === 'case:c1')).toEqual([]);
    expect([...kvs.data.keys()].sort()).toEqual(['case:c10', 'idx:100:c10', 'item:c10:100', 'settings', 'snap:c10:100:1']);
  });
});

describe('deleteCaseData is retry-safe', () => {
  it('keeps the case record until everything else is gone; a retry finishes', async () => {
    const mem = memoryKvs();
    await createCase(mem, { ...base, id: 'c1' });
    await upsertItem(mem, item());
    await addAudit(mem, { caseId: 'c1', at: 'x', who: 'a', what: 'w' });
    await mem.set(snapKey('c1', '100', 1), { text: 'secret' });
    let n = 0;
    const flaky = { ...mem, delete: async (k: string) => { if (++n === 2) throw new Error('timeout'); await mem.delete(k); } };
    await expect(deleteCaseData(flaky, 'c1')).rejects.toThrow('timeout');
    const c = await getCase(mem, 'c1');
    expect(c).toBeDefined();
    expect(c?.deleting).toBe(true);
    await deleteCaseData(mem, 'c1');
    expect([...mem.data.keys()]).toEqual([]);
  });
  it('the case record is the last key deleted', async () => {
    const mem = memoryKvs();
    await createCase(mem, { ...base, id: 'c1' });
    await upsertItem(mem, item());
    const order: string[] = [];
    await deleteCaseData({ ...mem, delete: async (k) => { order.push(k); await mem.delete(k); } }, 'c1');
    expect(order.at(-1)).toBe('case:c1');
  });
});

describe('snapKey', () => {
  it('builds snap:<case>:<content>:<n> and rejects colon ids', () => {
    expect(snapKey('c1', '100', 2)).toBe('snap:c1:100:2');
    expect(() => snapKey('c:1', '100', 1)).toThrow();
    expect(() => snapKey('c1', '1:0', 1)).toThrow();
  });
});

describe('createCase cannot set the deleting flag', () => {
  it('ignores deleting in the input', async () => {
    const kvs = memoryKvs();
    const c = await createCase(kvs, { ...base, id: 'c1', deleting: true } as never);
    expect(c.deleting).toBeUndefined();
    expect((await getCase(kvs, 'c1'))?.deleting).toBeUndefined();
  });
  it('deleteCaseData returns how many keys it removed', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...base, id: 'c1' });
    await upsertItem(kvs, item());
    expect(await deleteCaseData(kvs, 'c1')).toEqual({ done: true, removed: 3 }); // case, item, content index
  });
});

describe('closed stays closed', () => {
  it('a stale status write cannot reopen a closed case; closing again and non-status patches still work', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...base, id: 'c1' });
    await updateCase(kvs, 'c1', { status: 'closed', closedOn: '2026-12-01' });
    await expect(updateCase(kvs, 'c1', { status: 'pack-built' })).rejects.toBeInstanceOf(CaseClosed);
    await expect(updateCase(kvs, 'c1', { status: 'searching' })).rejects.toBeInstanceOf(CaseClosed);
    expect((await getCase(kvs, 'c1'))?.status).toBe('closed');
    await updateCase(kvs, 'c1', { packBuiltAt: 'x' });
    expect((await getCase(kvs, 'c1'))?.status).toBe('closed');
  });
});

describe('deleteCaseData is resumable', () => {
  it('stops at its deadline, keeps the flag and the case record, and a later call finishes', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...base, id: 'c1' });
    for (let i = 0; i < 20; i++) { await upsertItem(kvs, item({ contentId: String(100 + i) })); await addAudit(kvs, { caseId: 'c1', at: `t${i}`, who: 'a', what: 'w' }); }
    let calls = 0;
    let rounds = 0;
    for (;;) {
      rounds++;
      let budget = 10; // keys per round
      const r = await deleteCaseData(kvs, 'c1', { expired: () => budget-- <= 0 });
      if (r.done) break;
      expect((await getCase(kvs, 'c1'))?.deleting).toBe(true);
      calls += r.removed;
      expect(rounds).toBeLessThan(50);
    }
    expect(rounds).toBeGreaterThan(3);
    expect(calls).toBeGreaterThan(0);
    expect([...kvs.data.keys()]).toEqual([]);
  });
});

describe('deleting cases are inert', () => {
  async function half() {
    const kvs = memoryKvs();
    await createCase(kvs, { ...base, id: 'c1' });
    await createCase(kvs, { ...base, id: 'c2' });
    const flaky = { ...kvs, delete: async () => { throw new Error('timeout'); } };
    await expect(deleteCaseData(flaky, 'c1')).rejects.toThrow();
    return kvs;
  }
  it('listCases hides them; listCasesIncludingDeleting shows them', async () => {
    const kvs = await half();
    expect((await listCases(kvs)).map((c) => c.id)).toEqual(['c2']);
    expect((await listCasesIncludingDeleting(kvs)).map((c) => c.id).sort()).toEqual(['c1', 'c2']);
  });
  it('getActiveCase throws CaseBeingDeleted, returns active and undefined for missing; getCase stays raw', async () => {
    const kvs = await half();
    await expect(getActiveCase(kvs, 'c1')).rejects.toBeInstanceOf(CaseBeingDeleted);
    expect((await getActiveCase(kvs, 'c2'))?.id).toBe('c2');
    expect(await getActiveCase(kvs, 'zzz')).toBeUndefined();
    expect((await getCase(kvs, 'c1'))?.deleting).toBe(true);
  });
  it('updateCase refuses a deleting case and strips deleting from patches', async () => {
    const kvs = await half();
    await expect(updateCase(kvs, 'c1', { status: 'closed' })).rejects.toBeInstanceOf(CaseBeingDeleted);
    expect((await getCase(kvs, 'c1'))?.status).toBe('open');
    const u = await updateCase(kvs, 'c2', { deleting: true, status: 'searching' });
    expect(u.deleting).toBeUndefined();
    expect(u.status).toBe('searching');
    await updateCase(kvs, 'c2', { deleting: false });
    expect((await getCase(kvs, 'c2'))?.deleting).toBeUndefined();
  });
});
