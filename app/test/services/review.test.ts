import { describe, it, expect } from 'vitest';
import { getItemView, decide, setOverride, confirmSubject, setPolicy, setPause, setExtended, resolveProposal, unresolvedReason, listUnresolvedItems, withholdReasons, type ReviewDeps } from '../../src/services/review';
import { ConfluenceError, type ConfluenceApi } from '../../src/confluenceApi';
import type { AdfNode } from '../../src/engine/types';
import { createCase, getCase, updateCase } from '../../src/store/cases';
import { getItem, patchItemHold, upsertItem } from '../../src/store/items';
import { listAudit } from '../../src/store/audit';
import { addProposal, listProposals } from '../../src/store/proposals';
import { saveKnownPeople } from '../../src/store/people';
import { addHoldEvent, listHoldEvents } from '../../src/store/holdEvents';
import { saveSnapshot } from '../../src/store/snapshots';
import { writeSpanChunks } from '../../src/store/spans';
import { isPackStale } from '../../src/store/stale';
import type { CaseStatus, Item } from '../../src/store/types';
import { memoryKvs } from '../store/memoryKvs';

const doc = (text: string): AdfNode => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const NOW = '2026-12-20T12:00:00.000Z';
const TEXT = 'Jordan Rivers met Sam Lee. Mail jordan.rivers@example.com or sam.lee@example.com.';

function fakeApi(opts: { fail?: number; text?: string; probe?: number } = {}) {
  const calls: (number | undefined)[] = [];
  const probes: number[] = [];
  const api: ConfluenceApi = {
    async search() { throw new Error('n/a'); },
    async versionsAt() { throw new Error('versionsAt must not be used as an access probe'); },
    async canRead() { probes.push(1); if (opts.probe === 500) throw new ConfluenceError(500, 'HTTP 500'); return opts.probe === 404 ? 'notFound' : opts.probe === 403 ? 'forbidden' : 'ok'; },
    async listSpacesAsUser() { return []; }, async listSpacesAsApp() { return []; },
    async getBody(_ref, version) {
      calls.push(version);
      if (opts.fail) throw new ConfluenceError(opts.fail, `HTTP ${opts.fail}`);
      return { adf: doc(opts.text ?? TEXT), version: version ?? 9 };
    },
  };
  return { api, calls, probes };
}
const caseBase = { ownerAccountId: 'acc-owner', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' }, regime: 'UK' as const, receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: false } };
const item = (over: Partial<Item> = {}): Item => ({ caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...over });

async function setup(o: { status?: CaseStatus; fail?: number; text?: string; probe?: number; people?: string[] | null; items?: Partial<Item>[] } = {}) {
  const kvs = memoryKvs();
  await createCase(kvs, { ...caseBase, id: 'c1', status: o.status ?? 'reviewing' });
  for (const i of o.items ?? [{}]) await upsertItem(kvs, item(i));
  if (o.people !== null) await saveKnownPeople(kvs, 'c1', o.people ?? []);
  const { api, calls, probes } = fakeApi(o);
  const deps: ReviewDeps = { kvs, api, now: () => NOW };
  return { kvs, deps, calls, probes };
}
const auditWhats = async (kvs: ReturnType<typeof memoryKvs>) => (await listAudit(kvs, 'c1')).map((a) => a.what);

describe('getItemView', () => {
  it('reads the PINNED version (never current), re-detects with the final known people and builds redact + deadline', async () => {
    const { kvs, deps, calls } = await setup();
    await saveKnownPeople(kvs, 'c1', ['Sam Lee']);
    const v = await getItemView('c1', '100', deps);
    if ('notVisible' in v) throw new Error('unexpected');
    expect(calls).toEqual([2]);
    expect(v.flat.text).toBe(TEXT);
    const redacted = v.redact.map((s) => TEXT.slice(s.start, s.end));
    expect(redacted).toContain('Sam Lee');
    expect(redacted).toContain('sam.lee@example.com');
    expect(redacted).not.toContain('jordan.rivers@example.com');
    expect(v.deadline.dueOn).toBe('2027-01-01');
    expect(v.unresolved).toBeUndefined();
  });

  it('uses the item snapshot (no API read), or the snapshot recovered through its marker', async () => {
    const a = await setup();
    const keys = await saveSnapshot(a.kvs, 'c1', '100', doc('Snapshot text for Jordan Rivers'), 2);
    await patchItemHold(a.kvs, 'c1', '100', { snapshotKeys: keys });
    const v = await getItemView('c1', '100', a.deps);
    expect('notVisible' in v ? '' : v.flat.text).toBe('Snapshot text for Jordan Rivers');
    expect(a.calls).toEqual([]);
    // pointer lost: marker fallback
    const b = await setup();
    await saveSnapshot(b.kvs, 'c1', '100', doc('Marker text'), 2);
    const w = await getItemView('c1', '100', b.deps);
    expect('notVisible' in w ? '' : w.flat.text).toBe('Marker text');
    expect(b.calls).toEqual([]);
  });

  it.each([403, 404])('returns notVisible on HTTP %i and persists nothing', async (status) => {
    const { kvs, deps } = await setup({ fail: status });
    const before = JSON.stringify([...kvs.data.entries()]);
    const v = await getItemView('c1', '100', deps);
    expect(v).toMatchObject({ notVisible: true, item: { contentId: '100' } });
    expect('flat' in v).toBe(false);
    expect(JSON.stringify([...kvs.data.entries()])).toBe(before);
    expect((await getItem(kvs, 'c1', '100'))!.unavailable).toBeUndefined();
  });

  it('flags unresolved items and does not guess a text for an unpinned one', async () => {
    const { deps, calls } = await setup({ items: [{ pinnedVersion: 0, pinError: 'versions failed', needsManualReview: true }] });
    const v = await getItemView('c1', '100', deps);
    if ('notVisible' in v) throw new Error('unexpected');
    expect(v.flat.text).toBe('');
    expect(v.unresolved).toMatch(/versions failed/);
    expect(calls).toEqual([]);
  });
});

describe('decide', () => {
  it('refuses disclose on an unconfirmed ambiguous item, allows it after confirmSubject (audited)', async () => {
    const { kvs, deps } = await setup({ text: 'Jordan came by.' });
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow('Check this result first');
    await confirmSubject('c1', '100', 'u1', deps);
    const it2 = await decide('c1', '100', 'disclose', undefined, 'u1', deps);
    expect(it2.decision).toBe('disclose');
    expect(await auditWhats(kvs)).toEqual(['confirm-subject', 'decision']);
  });

  it('reads ambiguous spans through loadSpans (chunked spans are not ignored)', async () => {
    const { kvs, deps } = await setup({ text: 'nothing to see', items: [{ spans: [], spanChunks: 1 }] });
    await writeSpanChunks(kvs, 'c1', '100', [{ start: 0, end: 6, type: 'subject_ambiguous' }]);
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow('Check this result first');
  });

  it('withhold needs a regime exemption or other:<text>; stores the reason', async () => {
    const { deps } = await setup();
    await expect(decide('c1', '100', 'withhold', undefined, 'u1', deps)).rejects.toThrow(/reason/i);
    await expect(decide('c1', '100', 'withhold', 'because', 'u1', deps)).rejects.toThrow(/reason/i);
    await expect(decide('c1', '100', 'withhold', 'other:', 'u1', deps)).rejects.toThrow(/reason/i);
    const it2 = await decide('c1', '100', 'withhold', 'legal privilege', 'u1', deps);
    expect(it2).toMatchObject({ decision: 'withhold', withholdReason: 'legal privilege' });
    expect((await decide('c1', '100', 'withhold', 'other:client request', 'u1', deps)).withholdReason).toBe('other:client request');
    expect(withholdReasons('UK')).toContain('confidential reference');
    expect(withholdReasons('EU')).toContain('member-state exemption');
    expect(withholdReasons('UK')).not.toContain('member-state exemption');
  });

  it('an "other" withhold keeps a separate requester-facing reason; any other decision clears it', async () => {
    const { deps } = await setup();
    const a = await decide('c1', '100', 'withhold', 'other:per the board minutes', 'u1', deps, '  commercially   confidential ');
    expect(a).toMatchObject({ withholdReason: 'other:per the board minutes', requesterReason: 'commercially confidential' });
    await expect(decide('c1', '100', 'withhold', 'other:x', 'u1', deps, 'y'.repeat(301))).rejects.toThrow(/300/);
    expect((await decide('c1', '100', 'withhold', 'legal privilege', 'u1', deps, 'ignored')).requesterReason).toBeUndefined();
    await decide('c1', '100', 'withhold', 'other:again', 'u1', deps, 'shown');
    expect((await decide('c1', '100', 'unreviewed', undefined, 'u1', deps)).requesterReason).toBeUndefined();
  });

  it('EU regime: member-state exemption needs a specification', async () => {
    const kvs = memoryKvs();
    await createCase(kvs, { ...caseBase, regime: 'EU', id: 'c1', status: 'reviewing' });
    await upsertItem(kvs, item());
    await saveKnownPeople(kvs, 'c1', []);
    const deps: ReviewDeps = { kvs, api: fakeApi().api, now: () => NOW };
    expect((await decide('c1', '100', 'withhold', 'member-state exemption:Art 23 national law', 'u1', deps)).decision).toBe('withhold');
    await expect(decide('c1', '100', 'withhold', 'member-state exemption', 'u1', deps)).rejects.toThrow(/reason/i);
  });

  it('writes an audit entry with who, when, before and after; disclose clears the withhold reason', async () => {
    const { kvs, deps } = await setup({ text: 'plain text' });
    await decide('c1', '100', 'withhold', 'negotiations', 'u7', deps);
    await decide('c1', '100', 'disclose', undefined, 'u8', deps);
    const [a, b] = await listAudit(kvs, 'c1');
    expect(a).toMatchObject({ who: 'u7', at: NOW, what: 'decision', itemId: '100', before: { decision: 'unreviewed' }, after: { decision: 'withhold', withholdReason: 'negotiations' } });
    expect(b).toMatchObject({ who: 'u8', before: { decision: 'withhold', withholdReason: 'negotiations' }, after: { decision: 'disclose' } });
    expect((await getItem(kvs, 'c1', '100'))!.withholdReason).toBeUndefined();
  });

  it.each([
    ['needsManualReview', { needsManualReview: true, manualReviewReason: 'no highlight' }],
    ['pinError', { pinned: 0, pinError: 'no version', needsManualReview: true }],
    ['readError', { readError: 'shape', needsManualReview: true }],
  ])('refuses disclose while %s is set; withhold still works', async (_n, over) => {
    const { kvs, deps } = await setup({ text: 'plain', items: [{ ...(over as Partial<Item>), pinnedVersion: 2 }] });
    expect(unresolvedReason((await getItem(kvs, 'c1', '100'))!)).toBeTruthy();
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow(/cannot be disclosed yet/i);
    expect((await decide('c1', '100', 'withhold', 'not about subject', 'u1', deps)).decision).toBe('withhold');
    expect((await listUnresolvedItems(kvs, 'c1')).map((i) => i.contentId)).toEqual(['100']);
  });

  it('refuses disclose when the item is not visible to the reader; persists nothing', async () => {
    const { kvs, deps } = await setup({ fail: 404 });
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow(/cannot open/i);
    expect((await listAudit(kvs, 'c1'))).toEqual([]);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('unreviewed');
  });

  it('never overwrites hold-owned fields written after the reviewer loaded the item', async () => {
    const { kvs, deps } = await setup({ text: 'plain' });
    await getItemView('c1', '100', deps); // reviewer has the item open
    await patchItemHold(kvs, 'c1', '100', { snapshotKeys: await saveSnapshot(kvs, 'c1', '100', doc('x'), 2) }); // hold trigger fires
    await decide('c1', '100', 'disclose', undefined, 'u1', deps);
    await setOverride('c1', '100', { start: 0, end: 5, action: 'redact' }, undefined, 'u1', deps).catch(() => undefined);
    const it2 = (await getItem(kvs, 'c1', '100'))!;
    expect(it2.snapshotKeys).toEqual(['snap:c1:100:0']);
    expect(it2.decision).toBe('disclose');
    // unavailable survives too
    const b = await setup({ text: 'plain' });
    await patchItemHold(b.kvs, 'c1', '100', { unavailable: 'deleted' });
    await decide('c1', '100', 'withhold', 'negotiations', 'u1', b.deps);
    expect((await getItem(b.kvs, 'c1', '100'))!.unavailable).toBe('deleted');
  });

  it('a decision change on a pack-built case marks the pack stale and returns it to reviewing', async () => {
    const { kvs, deps } = await setup({ status: 'pack-built', text: 'plain' });
    await decide('c1', '100', 'disclose', undefined, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.status).toBe('reviewing');
    expect(await isPackStale(kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true);
    expect(await isPackStale(kvs, 'c1', '2026-12-21T00:00:00.000Z')).toBe(false);
  });

  it('refuses on a closed case', async () => {
    const { kvs, deps } = await setup({ status: 'closed' });
    await expect(decide('c1', '100', 'withhold', 'negotiations', 'u1', deps)).rejects.toThrow(/closed/i);
    expect(await listAudit(kvs, 'c1')).toEqual([]);
  });
});

describe('setOverride', () => {
  const sam = TEXT.indexOf('Sam Lee');
  it('accepts a whole-span override at exact offsets, audits it as an override, and changes the redaction', async () => {
    const { kvs, deps } = await setup();
    await saveKnownPeople(kvs, 'c1', ['Sam Lee']);
    const it2 = await setOverride('c1', '100', { start: sam, end: sam + 7, action: 'reveal' }, 'colleague is staff', 'u1', deps);
    expect(it2.overrides).toEqual([{ start: sam, end: sam + 7, action: 'reveal' }]);
    const v = await getItemView('c1', '100', deps);
    expect((v as { redact: { start: number }[] }).redact.map((s) => s.start)).not.toContain(sam);
    const a = (await listAudit(kvs, 'c1'))[0]!;
    expect(a).toMatchObject({ what: 'override', who: 'u1', at: NOW, itemId: '100', before: { overrides: [] }, after: { overrides: [{ start: sam, end: sam + 7, action: 'reveal' }], reason: 'colleague is staff' } });
  });

  it('rejects ranges that are not exactly a current span (partial, wider, off by one, shifted)', async () => {
    const { kvs, deps } = await setup();
    await saveKnownPeople(kvs, 'c1', ['Sam Lee']);
    for (const [s, e] of [[sam, sam + 3], [sam - 1, sam + 7], [sam + 1, sam + 7], [sam, sam + 8], [0, 3]] as const) {
      await expect(setOverride('c1', '100', { start: s, end: e, action: 'reveal' }, undefined, 'u1', deps)).rejects.toThrow(/whole highlighted/i);
    }
    expect((await getItem(kvs, 'c1', '100'))!.overrides).toEqual([]);
    expect(await listAudit(kvs, 'c1')).toEqual([]);
  });

  it('replaces an earlier override on the same span and "clear" removes it', async () => {
    const { kvs, deps } = await setup();
    await saveKnownPeople(kvs, 'c1', ['Sam Lee']);
    await setOverride('c1', '100', { start: sam, end: sam + 7, action: 'reveal' }, undefined, 'u1', deps);
    await setOverride('c1', '100', { start: sam, end: sam + 7, action: 'redact' }, undefined, 'u1', deps);
    expect((await getItem(kvs, 'c1', '100'))!.overrides).toEqual([{ start: sam, end: sam + 7, action: 'redact' }]);
    await setOverride('c1', '100', { start: sam, end: sam + 7, action: 'clear' }, undefined, 'u1', deps);
    expect((await getItem(kvs, 'c1', '100'))!.overrides).toEqual([]);
  });

  it('refuses when the text is not visible to the reader', async () => {
    const { deps } = await setup({ fail: 404 });
    await expect(setOverride('c1', '100', { start: 0, end: 3, action: 'reveal' }, undefined, 'u1', deps)).rejects.toThrow(/cannot open/i);
  });
});

describe('case settings', () => {
  it('setPolicy, setPause and setExtended update the case and write audit entries with before/after', async () => {
    const { kvs, deps } = await setup();
    await setPolicy('c1', { discloseStaffNames: true }, 'u1', deps);
    await setPause('c1', [{ kind: 'id', requestedOn: '2026-12-02' }], 'u1', deps);
    await setExtended('c1', true, 'u1', deps);
    const c = (await getCase(kvs, 'c1'))!;
    expect(c.policy.discloseStaffNames).toBe(true);
    expect(c.pauses).toEqual([{ kind: 'id', requestedOn: '2026-12-02' }]);
    expect(c.extended).toBe(true);
    const log = await listAudit(kvs, 'c1');
    expect(log.map((a) => a.what)).toEqual(['policy', 'pause', 'extended']);
    expect(log[0]).toMatchObject({ who: 'u1', before: { discloseStaffNames: false }, after: { discloseStaffNames: true } });
    expect(log[2]).toMatchObject({ before: false, after: true });
  });

  it('rejects malformed pauses', async () => {
    const { deps } = await setup();
    await expect(setPause('c1', [{ kind: 'id', requestedOn: '2/12/2026' }], 'u1', deps)).rejects.toThrow(/pause/i);
    await expect(setPause('c1', [{ kind: 'nope' as 'id', requestedOn: '2026-12-02' }], 'u1', deps)).rejects.toThrow(/pause/i);
    await expect(setPause('c1', [{ kind: 'id', requestedOn: '2026-12-05', receivedOn: '2026-12-02' }], 'u1', deps)).rejects.toThrow(/pause/i);
  });

  it('a policy change on a pack-built case marks the pack stale', async () => {
    const { kvs, deps } = await setup({ status: 'pack-built' });
    await setPolicy('c1', { discloseStaffNames: true }, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.status).toBe('reviewing');
    expect(await isPackStale(kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true);
  });
});

describe('resolveProposal', () => {
  const prop = (kvs: ReturnType<typeof memoryKvs>, kind: 'alias' | 'not-subject' | 'exemption' | 'cover-letter', payload: Record<string, string>, itemId?: string) =>
    addProposal(kvs, { caseId: 'c1', kind, payload, byAccountId: 'rovo-user', at: NOW, ...(itemId ? { itemId } : {}) });

  it('alias: adds to subject.aliases (deduped), marks accepted, audits', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'alias', { alias: 'JR' });
    await resolveProposal('c1', p.id, true, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.subject.aliases).toEqual(['JR']);
    expect((await listProposals(kvs, 'c1'))[0]!.status).toBe('accepted');
    const q = await prop(kvs, 'alias', { alias: 'jr' });
    await resolveProposal('c1', q.id, true, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.subject.aliases).toEqual(['JR']);
    const log = await listAudit(kvs, 'c1');
    expect(log.some((a) => a.what === 'proposal-accepted' && a.who === 'u1' && (a.after as { status: string }).status === 'accepted')).toBe(true);
    expect(log.some((a) => a.what === 'alias-added')).toBe(true);
  });

  it('not-subject: withholds with "not about subject" and does NOT mark the subject confirmed', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'not-subject', { quote: 'x' }, '100');
    await resolveProposal('c1', p.id, true, 'u1', deps);
    const it1 = (await getItem(kvs, 'c1', '100'))!;
    expect(it1).toMatchObject({ decision: 'withhold', withholdReason: 'not about subject' });
    expect(it1.ambiguousConfirmed).toBeFalsy();
    expect(await auditWhats(kvs)).toContain('decision');
  });

  it('after a not-subject accept, one disclose (the d key) cannot disclose the decoy', async () => {
    const { kvs, deps } = await setup({ text: 'Jordan came by.' });
    const p = await prop(kvs, 'not-subject', { quote: 'Jordan' }, '100');
    await resolveProposal('c1', p.id, true, 'u1', deps);
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow('Check this result first');
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('withhold');
  });

  it('exemption: withholds with that reason; an invalid exemption throws and stays pending', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'exemption', { exemptionType: 'management forecast' }, '100');
    await resolveProposal('c1', p.id, true, 'u1', deps);
    expect(await getItem(kvs, 'c1', '100')).toMatchObject({ decision: 'withhold', withholdReason: 'management forecast' });
    const bad = await prop(kvs, 'exemption', { exemptionType: 'vibes' }, '100');
    await expect(resolveProposal('c1', bad.id, true, 'u1', deps)).rejects.toThrow(/withhold this/i);
    expect((await listProposals(kvs, 'c1')).find((x) => x.id === bad.id)!.status).toBe('pending');
  });

  it('cover-letter: stores the text on the case', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'cover-letter', { text: 'Dear Jordan, ...' });
    await resolveProposal('c1', p.id, true, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.coverLetter).toBe('Dear Jordan, ...');
  });

  it('reject: changes nothing but the status; audited; cannot be resolved twice', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'not-subject', {}, '100');
    await resolveProposal('c1', p.id, false, 'u1', deps);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('unreviewed');
    expect((await listProposals(kvs, 'c1'))[0]!.status).toBe('rejected');
    expect(await auditWhats(kvs)).toEqual(['proposal-rejected']);
    await expect(resolveProposal('c1', p.id, true, 'u1', deps)).rejects.toThrow(/already/i);
  });

  it('rejects a proposal for an item that is not in the case, and unknown proposals', async () => {
    const { kvs, deps } = await setup();
    const p = await prop(kvs, 'not-subject', {}, '999');
    await expect(resolveProposal('c1', p.id, true, 'u1', deps)).rejects.toThrow(/not in this case/i);
    await expect(resolveProposal('c1', 'nope', true, 'u1', deps)).rejects.toThrow(/suggestion not found/i);
  });

  it('refuses to accept an item proposal when the reader cannot see the item; rejecting still works', async () => {
    const { kvs, deps } = await setup({ probe: 403 });
    const p = await prop(kvs, 'exemption', { exemptionType: 'negotiations', quote: 'q' }, '100');
    await expect(resolveProposal('c1', p.id, true, 'u1', deps)).rejects.toThrow(/cannot open/i);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('unreviewed');
    expect((await listProposals(kvs, 'c1'))[0]!.status).toBe('pending');
    await resolveProposal('c1', p.id, false, 'u1', deps);
    expect((await listProposals(kvs, 'c1'))[0]!.status).toBe('rejected');
  });

  it('accepting an item proposal on a pack-built case marks the pack stale', async () => {
    const { kvs, deps } = await setup({ status: 'pack-built' });
    const p = await prop(kvs, 'not-subject', {}, '100');
    await resolveProposal('c1', p.id, true, 'u1', deps);
    expect((await getCase(kvs, 'c1'))!.status).toBe('reviewing');
  });
});

void updateCase;

describe('decision gates', () => {
  it('people never saved -> peopleIncomplete on the view and disclose refused; [] saved is fine; withhold allowed', async () => {
    const a = await setup({ text: 'plain', people: null });
    const v = await getItemView('c1', '100', a.deps);
    expect((v as { peopleIncomplete?: boolean }).peopleIncomplete).toBe(true);
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', a.deps)).rejects.toThrow(/Run the search again to complete it/);
    expect((await decide('c1', '100', 'withhold', 'negotiations', 'u1', a.deps)).decision).toBe('withhold');
    const b = await setup({ text: 'plain', people: [] });
    expect((await getItemView('c1', '100', b.deps) as { peopleIncomplete?: boolean }).peopleIncomplete).toBeUndefined();
    expect((await decide('c1', '100', 'disclose', undefined, 'u1', b.deps)).decision).toBe('disclose');
  });

  const sam = TEXT.indexOf('Sam Lee');
  it('a stale redact override is still applied (clamped) and reported; disclose refused until cleared', async () => {
    // Sam Lee is NOT a known person now, so no current span matches the stored override.
    const { kvs, deps } = await setup({ items: [{ overrides: [{ start: sam, end: sam + 7, action: 'redact' }, { start: 5000, end: 6000, action: 'redact' }] }] });
    const v = await getItemView('c1', '100', deps) as { redact: { start: number; end: number }[]; staleOverrides: unknown[] };
    expect(v.redact.some((s) => s.start === sam && s.end === sam + 7)).toBe(true);
    expect(v.redact.every((s) => s.end <= TEXT.length)).toBe(true);
    expect(v.staleOverrides).toHaveLength(2);
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', deps)).rejects.toThrow(/manual redaction/i);
    await setOverride('c1', '100', { start: sam, end: sam + 7, action: 'clear' }, undefined, 'u1', deps);
    await setOverride('c1', '100', { start: 5000, end: 6000, action: 'clear' }, undefined, 'u1', deps);
    expect((await getItem(kvs, 'c1', '100'))!.overrides).toEqual([]);
    expect((await decide('c1', '100', 'disclose', undefined, 'u1', deps)).decision).toBe('disclose');
  });

  it('a stale reveal override is not applied, is reported, and blocks disclose', async () => {
    const bad = await setup({ items: [{ overrides: [{ start: sam, end: sam + 3, action: 'reveal' }] }] });
    await saveKnownPeople(bad.kvs, 'c1', ['Sam Lee']);
    const v = await getItemView('c1', '100', bad.deps) as { redact: { start: number; end: number }[]; staleOverrides: { action: string }[] };
    expect(v.staleOverrides).toEqual([{ start: sam, end: sam + 3, action: 'reveal' }]);
    expect(v.redact.some((s) => s.start === sam && s.end === sam + 7)).toBe(true); // reveal did not drop the real span
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', bad.deps)).rejects.toThrow(/manual redaction/i);
  });

  const snapItem = async (o: Parameters<typeof setup>[0] = {}) => {
    const x = await setup({ text: 'live text', ...o });
    const keys = await saveSnapshot(x.kvs, 'c1', '100', doc('Snapshot text'), 2);
    await patchItemHold(x.kvs, 'c1', '100', { snapshotKeys: keys });
    return x;
  };
  it('snapshot + probe ok -> serves the snapshot (view, decide, override)', async () => {
    const x = await snapItem();
    const v = await getItemView('c1', '100', x.deps);
    expect((v as { flat: { text: string } }).flat.text).toBe('Snapshot text');
    expect(x.probes.length).toBeGreaterThan(0);
    expect((await decide('c1', '100', 'disclose', undefined, 'u1', x.deps)).decision).toBe('disclose');
  });
  it.each([404, 403])('snapshot + probe %i and no gone event -> notVisible, nothing persisted', async (probe) => {
    const x = await snapItem({ probe });
    const before = JSON.stringify([...x.kvs.data.entries()]);
    expect(await getItemView('c1', '100', x.deps)).toMatchObject({ notVisible: true });
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', x.deps)).rejects.toThrow(/cannot open/i);
    await expect(setOverride('c1', '100', { start: 0, end: 4, action: 'reveal' }, undefined, 'u1', x.deps)).rejects.toThrow(/cannot open/i);
    expect(JSON.stringify([...x.kvs.data.entries()])).toBe(before);
  });
  it.each([
    ['trashed', {}], ['deleted', {}], ['detected-on-load', { gone: 'trashed' }], ['detected-on-load', { gone: 'missing' }],
  ] as const)('snapshot + probe 404 + %s %j hold event -> serves the snapshot (view, decide, override)', async (kind, extra) => {
    const x = await snapItem({ probe: 404 });
    await addHoldEvent(x.kvs, { caseId: 'c1', id: `100-${kind}-x`, contentId: '100', fromVersion: 2, at: NOW, kind, snapshotted: true, ...extra });
    expect((await listHoldEvents(x.kvs, 'c1')).length).toBe(1);
    const v = await getItemView('c1', '100', x.deps);
    expect((v as { flat: { text: string } }).flat.text).toBe('Snapshot text');
    expect((await decide('c1', '100', 'disclose', undefined, 'u1', x.deps)).decision).toBe('disclose');
    await expect(setOverride('c1', '100', { start: 0, end: 8, action: 'redact' }, undefined, 'u1', x.deps)).rejects.toThrow(/whole highlighted/); // reached the span check: the snapshot was served
  });
  it('a 403 probe is notVisible even with a gone event; a hold event for another item does not count', async () => {
    const x = await snapItem({ probe: 403 });
    await addHoldEvent(x.kvs, { caseId: 'c1', id: '100-trashed-x', contentId: '100', fromVersion: 2, at: NOW, kind: 'trashed', snapshotted: true });
    expect(await getItemView('c1', '100', x.deps)).toMatchObject({ notVisible: true });
    const y = await snapItem({ probe: 404 });
    await addHoldEvent(y.kvs, { caseId: 'c1', id: '999-trashed-x', contentId: '999', fromVersion: 2, at: NOW, kind: 'trashed', snapshotted: true });
    await addHoldEvent(y.kvs, { caseId: 'c1', id: '100-edited-x', contentId: '100', fromVersion: 2, toVersion: 3, at: NOW, kind: 'edited', snapshotted: true });
    expect(await getItemView('c1', '100', y.deps)).toMatchObject({ notVisible: true });
  });
  it('a probe failure other than 403/404 gives no text (fail closed) and never calls versionsAt', async () => {
    const x = await snapItem({ probe: 500 });
    expect(await getItemView('c1', '100', x.deps)).toMatchObject({ textSource: 'none' });
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', x.deps)).rejects.toThrow(/access check/);
  });

  it('accepting an alias or cover-letter proposal on a pack-built case marks the pack stale', async () => {
    for (const [kind, payload] of [['alias', { alias: 'JR' }], ['cover-letter', { text: 'Dear' }]] as const) {
      const { kvs, deps } = await setup({ status: 'pack-built' });
      const p = await addProposal(kvs, { caseId: 'c1', kind, payload: { ...payload }, byAccountId: 'r', at: NOW });
      await resolveProposal('c1', p.id, true, 'u1', deps);
      expect((await getCase(kvs, 'c1'))!.status).toBe('reviewing');
      expect(await isPackStale(kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true);
    }
  });

  it('the stale-overrides gate is re-checked against the freshly read overrides', async () => {
    const { kvs, deps } = await setup({ text: 'plain' });
    let first = true;
    const racy = { ...kvs, get: async <T,>(k: string): Promise<T | undefined> => {
      const v = await kvs.get<T>(k);
      if (k === 'item:c1:100' && !first) return { ...(v as object), overrides: [{ start: 1, end: 3, action: 'reveal' }] } as T;
      return v;
    } };
    const orig = deps.api.getBody;
    deps.api.getBody = async (...a) => { first = false; return orig(...a); };
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', { ...deps, kvs: racy })).rejects.toThrow(/manual redaction/i);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('unreviewed');
  });

  it('the disclose gates are checked against the freshly read item', async () => {
    const { kvs, deps } = await setup({ text: 'plain' });
    // item becomes unresolved between the pre-checks and the write
    let first = true;
    const racy = { ...kvs, get: async <T,>(k: string): Promise<T | undefined> => {
      const v = await kvs.get<T>(k);
      if (k === 'item:c1:100' && !first) return { ...(v as object), needsManualReview: true } as T;
      return v;
    } };
    const orig = deps.api.getBody;
    deps.api.getBody = async (...a) => { first = false; return orig(...a); };
    await expect(decide('c1', '100', 'disclose', undefined, 'u1', { ...deps, kvs: racy })).rejects.toThrow(/cannot be disclosed yet/i);
    expect((await getItem(kvs, 'c1', '100'))!.decision).toBe('unreviewed');
  });
});
