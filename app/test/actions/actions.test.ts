import { describe, it, expect, vi } from 'vitest';
import { makeActions, ACTION_KEYS, ART15_CHECKLIST, EXEMPTION_TYPES } from '../../src/actions/actions';
import { makeGuards } from '../../src/guarded';
import { memoryKvs } from '../store/memoryKvs';
import { getSettings, saveSettings } from '../../src/store/settings';
import { createCase, updateCase } from '../../src/store/cases';
import { upsertItem } from '../../src/store/items';
import { listProposals } from '../../src/store/proposals';
import { saveKnownPeople } from '../../src/store/people';
import { addSearchRun } from '../../src/store/searchRuns';
import type { ConfluenceApi } from '../../src/confluenceApi';
import type { AdfNode, Span, SubjectProfile } from '../../src/engine/types';
import type { Item } from '../../src/store/types';
import { LABEL_CONTACT, LABEL_THIRD_PARTY } from '../../src/engine/policy';

// ---------- fixtures (fictional people only) ----------
const subject: SubjectProfile = { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' };
const para = (...content: AdfNode[]): AdfNode => ({ type: 'paragraph', content });
const t = (text: string): AdfNode => ({ type: 'text', text });
const mention = (id: string, text: string): AdfNode => ({ type: 'mention', attrs: { id, text } });
const doc = (...content: AdfNode[]): AdfNode => ({ type: 'doc', content });
const textDoc = (s: string) => doc(para(t(s)));

function fakeApi(bodies: Record<string, AdfNode>, opts: { notVisible?: string[] } = {}): ConfluenceApi {
  return {
    search: async () => ({ results: [] }),
    getBody: async (ref, version) => {
      if (opts.notVisible?.includes(ref.contentId)) { const { ConfluenceError } = await import('../../src/confluenceApi'); throw new ConfluenceError(404, 'nf'); }
      const adf = bodies[ref.contentId];
      if (!adf) throw new Error(`no body ${ref.contentId}`);
      return { adf, version: version ?? 1 };
    },
    versionsAt: async () => [{ number: 2, when: '2026-11-01T00:00:00.000Z' }],
    canRead: async () => 'ok',
    listSpacesAsUser: async () => [],
    listSpacesAsApp: async () => [],
  };
}

const item = (caseId: string, contentId: string, extra: Partial<Item> = {}): Item => ({
  caseId, contentId, type: 'page', spaceKey: 'HR', title: `Page ${contentId}`, pinnedVersion: 2, createdAfterRequest: false,
  reasons: ['mentioned'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [], ...extra,
});

async function setup(opts: { member?: boolean; bodies?: Record<string, AdfNode>; subj?: SubjectProfile; discloseStaffNames?: boolean; notVisible?: string[]; wrapApi?: (a: ConfluenceApi) => ConfluenceApi; clock?: () => number; budgetMs?: number } = {}) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid' });
  const isGroupMember = vi.fn(async () => opts.member ?? true);
  const guards = makeGuards({ kvs, isGroupMember });
  const bodies: Record<string, AdfNode> = { ...(opts.bodies ?? {}) };
  const mk = () => fakeApi(bodies, { notVisible: opts.notVisible });
  const a = makeActions({
    guardedAction: guards.guardedAction, kvs, api: () => (opts.wrapApi ? opts.wrapApi(mk()) : mk()), now: () => '2026-12-15T10:00:00.000Z',
    ...(opts.clock ? { clock: opts.clock } : {}), ...(opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}),
  });
  const c = await createCase(kvs, {
    ownerAccountId: 'u1', subject: opts.subj ?? subject, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false,
    policy: { discloseStaffNames: opts.discloseStaffNames ?? false },
  });
  await saveKnownPeople(kvs, c.id, ['Sam Patel']);
  return { kvs, a, c, bodies, isGroupMember };
}
const ctx = (accountId = 'u1') => ({ principal: { accountId } });

/** Snapshot of every case and item record (what proposals must never change). */
const stateOf = (kvs: ReturnType<typeof memoryKvs>) =>
  JSON.stringify([...kvs.data.entries()].filter(([k]) => k.startsWith('case:') || k.startsWith('item:')).sort(([x], [y]) => x.localeCompare(y)));

const spanOf = (text: string, needle: string, type: Span['type'], from = 0): Span => {
  const start = text.indexOf(needle, from);
  if (start < 0) throw new Error(`fixture: ${needle} not in text`);
  return { start, end: start + needle.length, type };
};

describe('Rovo actions', () => {
  it('exposes exactly the nine action keys', () => {
    expect([...ACTION_KEYS].sort()).toEqual([
      'draft-cover-letter', 'get-case-brief', 'list-ambiguous-hits', 'list-items-for-exemption-review', 'list-subject-context',
      'propose-alias', 'propose-exemption', 'propose-not-subject', 'save-cover-letter-draft',
    ]);
  });

  describe('authorisation', () => {
    const inputs = (caseId: string): Record<string, Record<string, unknown>> => ({
      'get-case-brief': { caseId },
      'list-ambiguous-hits': { caseId, page: 1 },
      'list-items-for-exemption-review': { caseId, page: 1 },
      'list-subject-context': { caseId, page: 1 },
      'propose-alias': { caseId, alias: 'JR', rationale: 'initials' },
      'propose-not-subject': { caseId, itemId: '1', quote: 'Jordan', rationale: 'r' },
      'propose-exemption': { caseId, itemId: '1', exemptionType: 'legal privilege', quote: 'Jordan', rationale: 'r' },
      'draft-cover-letter': { caseId },
      'save-cover-letter-draft': { caseId, text: 'Dear Jordan' },
    });

    it('every action refuses a non-member with "Not authorised for this case" and runs nothing', async () => {
      const { kvs, a, c } = await setup({ member: false, bodies: { 1: textDoc('Jordan said hi') } });
      await upsertItem(kvs, item(c.id, '1'));
      const before = JSON.stringify([...kvs.data.entries()]);
      for (const key of ACTION_KEYS) {
        await expect(a[key](inputs(c.id)[key]!, ctx()), key).rejects.toThrow('Not authorised for this case');
      }
      expect(JSON.stringify([...kvs.data.entries()])).toBe(before);
    });

    it('fails closed when the principal accountId is missing or blank (payload identity is ignored)', async () => {
      const { a, c, isGroupMember } = await setup();
      for (const key of ACTION_KEYS) {
        await expect(a[key]({ ...inputs(c.id)[key], context: { accountId: 'u1' } }, { principal: {} }), key).rejects.toThrow('Not authorised for this case');
        await expect(a[key]({ ...inputs(c.id)[key], accountId: 'u1' }, {}), key).rejects.toThrow('Not authorised for this case');
        await expect(a[key](inputs(c.id)[key]!, ctx('  ')), key).rejects.toThrow('Not authorised for this case');
      }
      expect(isGroupMember).not.toHaveBeenCalled();
    });

    it('refuses when no case team group is configured', async () => {
      const { kvs, a, c } = await setup();
      await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: '' });
      await expect(a['get-case-brief']({ caseId: c.id }, ctx())).rejects.toThrow('Not authorised for this case');
    });
  });

  describe('input validation', () => {
    it('rejects malformed case ids, unknown cases, bad pages and non-string inputs', async () => {
      const { a, c } = await setup();
      expect(await a['get-case-brief']({ caseId: 'a:b' }, ctx())).toMatchObject({ error: expect.stringMatching(/case id/i) });
      expect(await a['get-case-brief']({ caseId: 'x'.repeat(65) }, ctx())).toMatchObject({ error: expect.stringMatching(/case id/i) });
      expect(await a['get-case-brief']({ caseId: 42 }, ctx())).toMatchObject({ error: expect.stringMatching(/case id/i) });
      expect(await a['get-case-brief']({ caseId: 'nope' }, ctx())).toMatchObject({ error: expect.stringMatching(/not found/i) });
      expect(await a['list-ambiguous-hits']({ caseId: c.id, page: 0 }, ctx())).toMatchObject({ error: expect.stringMatching(/page/i) });
      expect(await a['list-ambiguous-hits']({ caseId: c.id, page: 1.5 }, ctx())).toMatchObject({ error: expect.stringMatching(/page/i) });
      expect(await a['list-ambiguous-hits']({ caseId: c.id, page: '2' }, ctx())).toMatchObject({ page: 2 });
      expect(await a['list-ambiguous-hits']({ caseId: c.id }, ctx())).toMatchObject({ page: 1 });
      expect(await a['propose-alias']({ caseId: c.id, alias: ['JR'], rationale: 'r' }, ctx())).toMatchObject({ error: expect.stringMatching(/alias/i) });
    });
  });

  describe('item checks on propose-*', () => {
    const text = 'Jordan Lee from Finance asked about the budget. Jordan Lee, not Jordan Rivers, owns it.';

    it('rejects an itemId that is not in the case, a malformed one, and one from another case', async () => {
      const { kvs, a, c } = await setup({ bodies: { 1: textDoc(text) } });
      const other = await createCase(kvs, { ownerAccountId: 'u1', subject, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: false } });
      await upsertItem(kvs, item(other.id, '1'));
      for (const itemId of ['1', '999', 'a:b', '']) {
        expect(await a['propose-not-subject']({ caseId: c.id, itemId, quote: 'Jordan Lee', rationale: 'r' }, ctx()), itemId).toMatchObject({ error: expect.any(String) });
        expect(await a['propose-exemption']({ caseId: c.id, itemId, exemptionType: 'negotiations', quote: 'Jordan Lee', rationale: 'r' }, ctx()), itemId).toMatchObject({ error: expect.any(String) });
      }
      expect(await listProposals(kvs, c.id)).toEqual([]);
    });

    it('rejects a quote that is not in the pinned text, too short, too long, or unreadable', async () => {
      const { kvs, a, c, bodies } = await setup({ bodies: { 1: textDoc(text) }, notVisible: ['2'] });
      await upsertItem(kvs, item(c.id, '1'));
      await upsertItem(kvs, item(c.id, '2'));
      bodies['2'] = textDoc(text);
      const bad = [
        { itemId: '1', quote: 'Jordan Lee from Sales' },
        { itemId: '1', quote: 'J' },
        { itemId: '1', quote: 'x'.repeat(2000) },
        { itemId: '2', quote: 'Jordan Lee' },
      ];
      for (const b of bad) {
        expect(await a['propose-not-subject']({ caseId: c.id, ...b, rationale: 'r' }, ctx()), b.quote.slice(0, 20)).toMatchObject({ error: expect.any(String) });
        expect(await a['propose-exemption']({ caseId: c.id, ...b, exemptionType: 'negotiations', rationale: 'r' }, ctx())).toMatchObject({ error: expect.any(String) });
      }
      expect(await listProposals(kvs, c.id)).toEqual([]);
    });

    it('accepts a quote that differs only in whitespace, and stores the text as it appears in the item', async () => {
      const { kvs, a, c } = await setup({ bodies: { 1: doc(para(t('Jordan Lee from Finance')), para(t('asked about the budget.'))) } });
      await upsertItem(kvs, item(c.id, '1'));
      const r = await a['propose-not-subject']({ caseId: c.id, itemId: '1', quote: 'Finance   asked about', rationale: 'r' }, ctx());
      expect(r).toMatchObject({ proposalId: expect.any(String), status: 'pending' });
      const [p] = await listProposals(kvs, c.id);
      expect(p!.payload.quote).toBe('Finance\nasked about');
    });

    it('rejects exemption types outside the listed ones (and "not about subject", which has its own action)', async () => {
      const { kvs, a, c } = await setup({ bodies: { 1: textDoc(text) } });
      await upsertItem(kvs, item(c.id, '1'));
      for (const exemptionType of ['not about subject', 'national security', '', 'other:anything']) {
        expect(await a['propose-exemption']({ caseId: c.id, itemId: '1', exemptionType, quote: 'Jordan Lee', rationale: 'r' }, ctx()), exemptionType).toMatchObject({ error: expect.stringMatching(/exemption/i) });
      }
      const r = await a['propose-exemption']({ caseId: c.id, itemId: '1', exemptionType: 'Legal Privilege', quote: 'Jordan Lee', rationale: 'advice' }, ctx());
      expect(r).toMatchObject({ status: 'pending' });
      expect((await listProposals(kvs, c.id))[0]!.payload.exemptionType).toBe('legal privilege');
      expect(EXEMPTION_TYPES).toEqual(['legal privilege', 'management forecast', 'negotiations', 'confidential reference']);
    });
  });

  describe('paging and length', () => {
    it('list-ambiguous-hits returns at most 10 items per page, unconfirmed ambiguous items only', async () => {
      const { kvs, a, c, bodies } = await setup();
      for (let i = 0; i < 12; i++) {
        const id = String(100 + i);
        const s = `Note ${i}: Jordan will check.`;
        bodies[id] = textDoc(s);
        await upsertItem(kvs, item(c.id, id, { spans: [spanOf(s, 'Jordan', 'subject_ambiguous')] }));
      }
      await upsertItem(kvs, item(c.id, '200', { spans: [{ start: 0, end: 6, type: 'subject_ambiguous' }], ambiguousConfirmed: true }));
      await upsertItem(kvs, item(c.id, '201', { spans: [{ start: 0, end: 6, type: 'subject' }] }));
      const p1 = await a['list-ambiguous-hits']({ caseId: c.id, page: 1 }, ctx()) as { items: { itemId: string; windows: string[] }[]; totalItems: number; nextPage?: number };
      expect(p1.items).toHaveLength(10);
      expect(p1.totalItems).toBe(12);
      expect(p1.nextPage).toBe(2);
      expect(p1.items[0]!.windows[0]).toContain('Jordan will check');
      const p2 = await a['list-ambiguous-hits']({ caseId: c.id, page: 2 }, ctx()) as typeof p1;
      expect(p2.items).toHaveLength(2);
      expect(p2.nextPage).toBeUndefined();
      expect([...p1.items, ...p2.items].map((x) => x.itemId)).not.toContain('200');
    });

    it('list-items-for-exemption-review returns at most 5 items per page, text truncated to 2,000 characters', async () => {
      const { kvs, a, c, bodies } = await setup();
      for (let i = 0; i < 7; i++) {
        const id = String(300 + i);
        bodies[id] = textDoc(`Item ${i} `.padEnd(5000, 'z'));
        await upsertItem(kvs, item(c.id, id));
      }
      await upsertItem(kvs, item(c.id, '399', { decision: 'withhold', withholdReason: 'legal privilege' }));
      const p1 = await a['list-items-for-exemption-review']({ caseId: c.id, page: 1 }, ctx()) as { items: { itemId: string; text: string; truncated: boolean; textLength: number }[]; totalItems: number; exemptionTypes: string[] };
      expect(p1.items).toHaveLength(5);
      expect(p1.totalItems).toBe(7);
      for (const x of p1.items) { expect(x.text.length).toBe(2000); expect(x.truncated).toBe(true); expect(x.textLength).toBe(5000); }
      expect(p1.exemptionTypes).toEqual(EXEMPTION_TYPES);
      const p2 = await a['list-items-for-exemption-review']({ caseId: c.id, page: 2 }, ctx()) as typeof p1;
      expect(p2.items).toHaveLength(2);
    });

    it('list-subject-context returns at most 10 items per page', async () => {
      const { kvs, a, c, bodies } = await setup();
      for (let i = 0; i < 13; i++) {
        const id = String(400 + i);
        const s = `Thanks to Jordan Rivers (JR) for item ${i}.`;
        bodies[id] = textDoc(s);
        await upsertItem(kvs, item(c.id, id, { spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      }
      const p1 = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx()) as { items: unknown[]; totalItems: number };
      expect(p1.items).toHaveLength(10);
      expect(p1.totalItems).toBe(13);
      expect(((await a['list-subject-context']({ caseId: c.id, page: 2 }, ctx())) as { items: unknown[] }).items).toHaveLength(3);
    });

    it('an item whose text cannot be read is listed with a reason, not dropped, and leaks nothing', async () => {
      const { kvs, a, c } = await setup({ notVisible: ['500'] });
      await upsertItem(kvs, item(c.id, '500', { spans: [{ start: 0, end: 13, type: 'subject' }] }));
      const r = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx()) as { items: { itemId: string; windows: string[]; textUnavailable?: string }[] };
      expect(r.items[0]).toMatchObject({ itemId: '500', windows: [], textUnavailable: expect.stringMatching(/not visible/i) });
    });
  });

  describe('context windows', () => {
    it('list-subject-context gives ~400-character windows around each subject span, merging overlaps', async () => {
      const filler = (n: number) => 'lorem ipsum '.repeat(n);
      const s = `${filler(80)}Jordan Rivers, also called JR, ${filler(80)}the new QA lead Jordan Rivers ${filler(1)}again Jordan Rivers ${filler(80)}`;
      const spans = [spanOf(s, 'Jordan Rivers', 'subject'), spanOf(s, 'Jordan Rivers', 'subject', s.indexOf('QA lead')), spanOf(s, 'Jordan Rivers', 'subject', s.indexOf('again'))];
      const { kvs, a, c } = await setup({ bodies: { 600: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '600', { spans }));
      const r = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx()) as { items: { windows: string[] }[] };
      const w = r.items[0]!.windows;
      expect(w).toHaveLength(2); // the 2nd and 3rd spans are close: one merged window
      expect(w[0]).toContain('Jordan Rivers, also called JR');
      expect(w[0]!.length).toBeGreaterThanOrEqual(380);
      expect(w[0]!.length).toBeLessThanOrEqual(420);
      expect(w[1]).toContain('the new QA lead Jordan Rivers');
      expect(w[1]).toContain('again Jordan Rivers');
      expect(w[1]!.length).toBeLessThanOrEqual(420 + 60);
    });

    it('list-ambiguous-hits gives ~300-character windows', async () => {
      const s = `${'x '.repeat(300)}Jordan from Finance${' y'.repeat(300)}`;
      const { kvs, a, c } = await setup({ bodies: { 601: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '601', { spans: [spanOf(s, 'Jordan', 'subject_ambiguous')] }));
      const r = await a['list-ambiguous-hits']({ caseId: c.id, page: 1 }, ctx()) as { items: { windows: string[] }[] };
      expect(r.items[0]!.windows[0]).toContain('Jordan from Finance');
      expect(r.items[0]!.windows[0]!.length).toBeGreaterThanOrEqual(290);
      expect(r.items[0]!.windows[0]!.length).toBeLessThanOrEqual(310);
    });

    it('works for the sample case: no accountId, mentions matched by display name', async () => {
      const subj: SubjectProfile = { ...subject, matchMentionsByName: true };
      const body = doc(para(t('Welcome '), mention('712020:fictional-0001', '@Jordan Rivers'), t(' — JR to the team as the new QA lead.')));
      const { kvs, a, c } = await setup({ subj, bodies: { 700: body } });
      await upsertItem(kvs, item(c.id, '700', { spans: [{ start: 8, end: 22, type: 'subject' }] }));
      const r = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx()) as { items: { windows: string[] }[] };
      expect(r.items[0]!.windows[0]).toContain('@Jordan Rivers — JR to the team as the new QA lead.');
    });
  });

  describe('proposals only', () => {
    it('propose-* and save-cover-letter-draft store pending proposals and change no item or case state', async () => {
      const s = 'Advice from counsel on the Jordan Rivers matter. Jordan Lee drafted the note.';
      const { kvs, a, c } = await setup({ bodies: { 800: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '800', { spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      const before = stateOf(kvs);
      const results = [
        await a['propose-alias']({ caseId: c.id, alias: 'JR', rationale: 'Used for the subject in the retro.' }, ctx()),
        await a['propose-not-subject']({ caseId: c.id, itemId: '800', quote: 'Jordan Lee drafted the note', rationale: 'A different Jordan.' }, ctx()),
        await a['propose-exemption']({ caseId: c.id, itemId: '800', exemptionType: 'legal privilege', quote: 'Advice from counsel', rationale: 'Legal advice.' }, ctx()),
        await a['save-cover-letter-draft']({ caseId: c.id, text: 'Dear [name],\nThank you for your request.' }, ctx()),
      ];
      for (const r of results) expect(r).toMatchObject({ status: 'pending', proposalId: expect.any(String) });
      expect(stateOf(kvs)).toBe(before);
      const props = await listProposals(kvs, c.id);
      expect(props.map((p) => p.kind).sort()).toEqual(['alias', 'cover-letter', 'exemption', 'not-subject']);
      for (const p of props) expect(p).toMatchObject({ status: 'pending', byAccountId: 'u1', at: '2026-12-15T10:00:00.000Z', caseId: c.id });
      expect(props.find((p) => p.kind === 'alias')!.payload).toEqual({ alias: 'JR', rationale: 'Used for the subject in the retro.' });
      expect(props.find((p) => p.kind === 'cover-letter')!.payload.text).toBe('Dear [name],\nThank you for your request.');
      expect(props.find((p) => p.kind === 'exemption')).toMatchObject({ itemId: '800', payload: { exemptionType: 'legal privilege', quote: 'Advice from counsel' } });
    });

    it('the same pending proposal is not stored twice', async () => {
      const { kvs, a, c } = await setup();
      const r1 = await a['propose-alias']({ caseId: c.id, alias: 'JR', rationale: 'one' }, ctx()) as { proposalId: string };
      const r2 = await a['propose-alias']({ caseId: c.id, alias: ' jr ', rationale: 'two' }, ctx()) as { proposalId: string; duplicate?: boolean };
      expect(r2.proposalId).toBe(r1.proposalId);
      expect(r2.duplicate).toBe(true);
      expect(await listProposals(kvs, c.id)).toHaveLength(1);
    });

    it('propose-alias refuses unusable aliases: existing names, the bare first name, too long, no letters, line breaks', async () => {
      const { kvs, a, c } = await setup();
      await updateCase(kvs, c.id, { subject: { ...subject, aliases: ['Jo'] } });
      for (const alias of ['Jordan Rivers', 'jo', 'Jordan', 'x'.repeat(61), '123', 'J\nR', '']) {
        expect(await a['propose-alias']({ caseId: c.id, alias, rationale: 'r' }, ctx()), alias).toMatchObject({ error: expect.any(String) });
      }
      expect(await listProposals(kvs, c.id)).toEqual([]);
    });

    it('refuses proposals on a closed case', async () => {
      const { kvs, a, c } = await setup();
      await updateCase(kvs, c.id, { status: 'closed' });
      expect(await a['propose-alias']({ caseId: c.id, alias: 'JR', rationale: 'r' }, ctx())).toMatchObject({ error: expect.stringMatching(/closed/i) });
      expect(await a['save-cover-letter-draft']({ caseId: c.id, text: 'Dear' }, ctx())).toMatchObject({ error: expect.stringMatching(/closed/i) });
    });

    it('caps the cover letter and rationale lengths', async () => {
      const { a, c } = await setup();
      expect(await a['save-cover-letter-draft']({ caseId: c.id, text: 'x'.repeat(20001) }, ctx())).toMatchObject({ error: expect.stringMatching(/long/i) });
      expect(await a['save-cover-letter-draft']({ caseId: c.id, text: '   ' }, ctx())).toMatchObject({ error: expect.any(String) });
      expect(await a['propose-alias']({ caseId: c.id, alias: 'JR', rationale: 'x'.repeat(1001) }, ctx())).toMatchObject({ error: expect.stringMatching(/rationale/i) });
    });
  });

  describe('quotes are evidence, shown with the item\'s current redaction', () => {
    it('third-party names and contact details inside a quote are stored redacted; the subject is not', async () => {
      const s = 'Jordan Rivers met Sam Patel (sam.patel@example.com, 07700 900123) about the review.';
      const { kvs, a, c } = await setup({ bodies: { 900: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '900', { spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      await a['propose-exemption']({ caseId: c.id, itemId: '900', exemptionType: 'confidential reference', quote: s, rationale: 'r' }, ctx());
      const q = (await listProposals(kvs, c.id))[0]!.payload.quote!;
      expect(q).toBe(`Jordan Rivers met ${LABEL_THIRD_PARTY} (${LABEL_CONTACT}, ${LABEL_CONTACT}) about the review.`);
    });

    it('follows the case policy (staff names disclosed) and the item\'s overrides', async () => {
      const s = 'Sam Patel wrote to sam.patel@example.com today.';
      const { kvs, a, c } = await setup({ bodies: { 901: textDoc(s) }, discloseStaffNames: true });
      const email = spanOf(s, 'sam.patel@example.com', 'tp_email');
      await upsertItem(kvs, item(c.id, '901', { overrides: [{ ...email, action: 'reveal' }] }));
      await a['propose-not-subject']({ caseId: c.id, itemId: '901', quote: 'Sam Patel wrote to sam.patel@example.com', rationale: 'r' }, ctx());
      expect((await listProposals(kvs, c.id))[0]!.payload.quote).toBe('Sam Patel wrote to sam.patel@example.com');
    });

    it('a redaction that starts before the quote is still applied to the part inside it', async () => {
      const s = 'Contact sam.patel@example.com today.';
      const { kvs, a, c } = await setup({ bodies: { 902: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '902'));
      await a['propose-not-subject']({ caseId: c.id, itemId: '902', quote: 'example.com today', rationale: 'r' }, ctx());
      expect((await listProposals(kvs, c.id))[0]!.payload.quote).toBe(`${LABEL_CONTACT} today`);
    });

    it('contact details in the rationale are masked; names are kept', async () => {
      const s = 'Jordan Lee from Finance.';
      const { kvs, a, c } = await setup({ bodies: { 903: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '903'));
      await a['propose-not-subject']({ caseId: c.id, itemId: '903', quote: 'Jordan Lee from Finance', rationale: 'This is Jordan Lee (jordan.lee@example.com), not the subject.' }, ctx());
      expect((await listProposals(kvs, c.id))[0]!.payload.rationale).toBe(`This is Jordan Lee (${LABEL_CONTACT}), not the subject.`);
    });
  });

  describe('case brief and cover letter', () => {
    it('get-case-brief: this case only, counts, no contact details, personal spaces masked', async () => {
      const { kvs, a, c } = await setup();
      await createCase(kvs, { ownerAccountId: 'u2', subject: { ...subject, fullNames: ['Riley Other'] }, regime: 'EU', receivedOn: '2026-11-01', pauses: [], extended: false, policy: { discloseStaffNames: false } });
      await upsertItem(kvs, item(c.id, '1', { spaceKey: '~712020:abcdef', spans: [{ start: 0, end: 6, type: 'subject_ambiguous' }] }));
      await upsertItem(kvs, item(c.id, '2', { decision: 'withhold', withholdReason: 'legal privilege' }));
      await upsertItem(kvs, item(c.id, '3', { decision: 'disclose' }));
      await a['propose-alias']({ caseId: c.id, alias: 'JR', rationale: 'r' }, ctx());
      const b = await a['get-case-brief']({ caseId: c.id }, ctx());
      expect(b).toMatchObject({
        caseId: c.id, status: 'open', regime: 'UK', receivedOn: '2026-12-01',
        subject: { fullNames: ['Jordan Rivers'], aliases: [], firstName: 'Jordan' },
        items: { total: 3, unreviewed: 1, disclosed: 1, withheld: 1, ambiguousUnconfirmed: 1 },
        pendingProposals: 1, spaces: ['HR', '1 personal space'],
      });
      expect((b as { deadline: { dueOn: string } }).deadline.dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const json = JSON.stringify(b);
      expect(json).not.toContain('Riley');
      expect(json).not.toContain('example.com');
      expect(json).not.toContain('~712020');
      expect(json).not.toContain('u1');
    });

    it('list outputs mask personal-space keys', async () => {
      const s = 'Jordan Rivers is here.';
      const { kvs, a, c } = await setup({ bodies: { 10: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '10', { spaceKey: '~557058:abc', spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      const r = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx());
      expect(JSON.stringify(r)).not.toContain('~557058');
      expect((r as { items: { space: string }[] }).items[0]!.space).toBe('[personal space]');
      const e = await a['list-items-for-exemption-review']({ caseId: c.id, page: 1 }, ctx());
      expect(JSON.stringify(e)).not.toContain('~557058');
    });

    it('draft-cover-letter returns the case facts and the Art. 15(1)(a)–(h) checklist', async () => {
      const { kvs, a, c } = await setup();
      await upsertItem(kvs, item(c.id, '1', { decision: 'disclose' }));
      await upsertItem(kvs, item(c.id, '2', { decision: 'withhold', withholdReason: 'legal privilege' }));
      await upsertItem(kvs, item(c.id, '3', { decision: 'withhold', withholdReason: 'other:Sam Patel asked' }));
      await addSearchRun(kvs, { caseId: c.id, at: '2026-12-02T09:00:00.000Z', byAccountId: 'u1', queries: [], newItems: 3, coverage: { searchedSpaces: ['HR', '~712020:abc'], gapSpaces: ['SECRET'], outOfScope: [] } });
      const r = await a['draft-cover-letter']({ caseId: c.id }, ctx()) as { checklist: string[]; facts: Record<string, unknown>; instructions: string };
      expect(r.checklist).toEqual(ART15_CHECKLIST);
      expect(r.checklist).toHaveLength(8);
      expect(r.checklist.map((x) => x.slice(0, 3))).toEqual(['(a)', '(b)', '(c)', '(d)', '(e)', '(f)', '(g)', '(h)']);
      expect(r.checklist.join(' ')).toMatch(/purposes/);
      expect(r.checklist.join(' ')).toMatch(/supervisory authority/);
      expect(r.checklist.join(' ')).toMatch(/automated decision-making/);
      expect(r.facts).toMatchObject({
        caseId: c.id, regime: 'UK', receivedOn: '2026-12-01', subjectName: 'Jordan Rivers',
        itemsDisclosed: 1, itemsWithheld: 2, itemsUnreviewed: 0,
        withheldByReason: { 'legal privilege': 1, other: 1 },
        searchedSpaces: ['HR', '1 personal space'], lastSearchOn: '2026-12-02',
      });
      expect(r.facts.dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(JSON.stringify(r)).not.toContain('Sam Patel');
      expect(r.instructions).toMatch(/placeholder/i);
    });
  });

  describe('time budget and partial results', () => {
    it('list actions stop at the time budget and return a resume point; resuming covers the rest of the page', async () => {
      let t = 0;
      const { kvs, a, c, bodies } = await setup({
        clock: () => t, budgetMs: 12_000,
        wrapApi: (x) => ({ ...x, getBody: async (ref, v) => { t += 4000; return x.getBody(ref, v); } }),
      });
      for (let i = 0; i < 10; i++) {
        const id = String(100 + i);
        const s = `Note ${i}: Jordan Rivers was here.`;
        bodies[id] = textDoc(s);
        await upsertItem(kvs, item(c.id, id, { spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      }
      type R = { items: { itemId: string }[]; partial?: boolean; resume?: { page: number; from: number }; nextPage?: number };
      const r1 = await a['list-subject-context']({ caseId: c.id, page: 1 }, ctx()) as R;
      expect(r1.partial).toBe(true);
      expect(r1.items).toHaveLength(4); // one batch of 4, then the budget (12 s) is spent
      expect(r1.resume).toEqual({ page: 1, from: 4 });
      expect(r1.nextPage).toBeUndefined();
      const r2 = await a['list-subject-context']({ caseId: c.id, page: 1, from: 4 }, ctx()) as R;
      expect(r2.items.map((x) => x.itemId)).toEqual(['104', '105', '106', '107']);
      expect(r2.resume).toEqual({ page: 1, from: 8 });
      const r3 = await a['list-subject-context']({ caseId: c.id, page: 1, from: 8 }, ctx()) as R;
      expect(r3.items.map((x) => x.itemId)).toEqual(['108', '109']);
      expect(r3.partial).toBeUndefined();
      expect([...r1.items, ...r2.items, ...r3.items]).toHaveLength(10);
      expect(await a['list-subject-context']({ caseId: c.id, page: 1, from: 10 }, ctx())).toMatchObject({ error: expect.stringMatching(/from/i) });
      expect(await a['list-subject-context']({ caseId: c.id, page: 1, from: -1 }, ctx())).toMatchObject({ error: expect.stringMatching(/from/i) });
    });

    it('the budget applies to every list action', async () => {
      let t = 0;
      const { kvs, a, c, bodies } = await setup({ clock: () => t, budgetMs: 1, wrapApi: (x) => ({ ...x, getBody: async (ref, v) => { t += 10; return x.getBody(ref, v); } }) });
      for (let i = 0; i < 6; i++) {
        const id = String(200 + i);
        const s = `Jordan will check ${i}.`;
        bodies[id] = textDoc(s);
        await upsertItem(kvs, item(c.id, id, { spans: [spanOf(s, 'Jordan', 'subject_ambiguous')] }));
      }
      const amb = await a['list-ambiguous-hits']({ caseId: c.id }, ctx()) as { items: unknown[]; partial?: boolean; resume?: unknown };
      expect(amb).toMatchObject({ partial: true, resume: { page: 1, from: 4 } });
      expect(amb.items).toHaveLength(4);
      const ex = await a['list-items-for-exemption-review']({ caseId: c.id }, ctx()) as { items: unknown[]; partial?: boolean; resume?: unknown };
      expect(ex).toMatchObject({ partial: true, resume: { page: 1, from: 4 } });
    });

    it('item texts load concurrently, at most 4 at a time', async () => {
      let inFlight = 0;
      let peak = 0;
      const { kvs, a, c, bodies } = await setup({
        wrapApi: (x) => ({ ...x, getBody: async (ref, v) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; return x.getBody(ref, v); } }),
      });
      for (let i = 0; i < 10; i++) {
        const id = String(300 + i);
        bodies[id] = textDoc(`Jordan Rivers ${i}`);
        await upsertItem(kvs, item(c.id, id, { spans: [{ start: 0, end: 13, type: 'subject' }] }));
      }
      const r = await a['list-subject-context']({ caseId: c.id }, ctx()) as { items: { itemId: string }[] };
      expect(r.items.map((x) => x.itemId)).toEqual(Array.from({ length: 10 }, (_, i) => String(300 + i)));
      expect(peak).toBe(4);
    });

    it('one corrupt item (missing span chunk, failing read) is reported, not fatal', async () => {
      const { kvs, a, c, bodies } = await setup({
        wrapApi: (x) => ({ ...x, getBody: async (ref, v) => { if (ref.contentId === '402') throw new Error('boom'); return x.getBody(ref, v); } }),
      });
      bodies['401'] = textDoc('Jordan Rivers is fine.');
      await upsertItem(kvs, item(c.id, '400', { title: 'A broken', spans: [], spanChunks: 2 })); // chunks never written
      await upsertItem(kvs, item(c.id, '401', { title: 'B fine', spans: [{ start: 0, end: 13, type: 'subject' }] }));
      await upsertItem(kvs, item(c.id, '402', { title: 'C unreadable', spans: [{ start: 0, end: 13, type: 'subject' }] }));
      const r = await a['list-subject-context']({ caseId: c.id }, ctx()) as { items: { itemId: string; windows: string[]; textUnavailable?: string }[] };
      expect(r.items.map((x) => x.itemId)).toEqual(['400', '401', '402']);
      expect(r.items[0]).toMatchObject({ windows: [], textUnavailable: expect.stringMatching(/highlights/i) });
      expect(r.items[1]!.windows[0]).toContain('Jordan Rivers is fine');
      expect(r.items[2]).toMatchObject({ windows: [], textUnavailable: expect.stringMatching(/could not be loaded/i) });
      const b = await a['get-case-brief']({ caseId: c.id }, ctx());
      expect(b).toMatchObject({ items: { total: 3, highlightsIncomplete: 1 } });
      expect(await a['list-ambiguous-hits']({ caseId: c.id }, ctx())).toMatchObject({ items: [{ itemId: '400', textUnavailable: expect.stringMatching(/highlights/i) }] });
      const e = await a['list-items-for-exemption-review']({ caseId: c.id }, ctx()) as { items: { itemId: string; textUnavailable?: string }[] };
      expect(e.items.find((x) => x.itemId === '402')).toMatchObject({ textUnavailable: expect.stringMatching(/could not be loaded/i) });
    });

    it('personal-space keys are masked in titles, windows and exemption text', async () => {
      const s = 'Jordan Rivers moved the notes to ~712020abcdef and ~557058:0f1e2d.';
      const { kvs, a, c } = await setup({ bodies: { 500: textDoc(s) } });
      await upsertItem(kvs, item(c.id, '500', { title: 'Copied from ~712020abcdef', spans: [spanOf(s, 'Jordan Rivers', 'subject')] }));
      const r = await a['list-subject-context']({ caseId: c.id }, ctx()) as { items: { title: string; windows: string[] }[] };
      expect(r.items[0]!.title).toBe('Copied from [personal space]');
      expect(r.items[0]!.windows[0]).toBe('Jordan Rivers moved the notes to [personal space] and [personal space].');
      const e = await a['list-items-for-exemption-review']({ caseId: c.id }, ctx());
      expect(JSON.stringify(e)).not.toMatch(/~712020|~557058/);
    });

    it('third-party contact details in a saved cover letter are masked; the subject\'s own are kept', async () => {
      const { kvs, a, c } = await setup();
      await a['save-cover-letter-draft']({ caseId: c.id, text: 'Dear Jordan,\nWrite to jordan.rivers@example.com. Sam Patel (sam.patel@example.com, 07700 900123) handled it.' }, ctx());
      expect((await listProposals(kvs, c.id))[0]!.payload.text).toBe(`Dear Jordan,\nWrite to jordan.rivers@example.com. Sam Patel (${LABEL_CONTACT}, ${LABEL_CONTACT}) handled it.`);
    });
  });
  describe('aliases are bare phrases', () => {
    it('refuses directory annotations, dates, brackets and long phrases with a corrective error', async () => {
      const { kvs, a, c } = await setup();
      for (const alias of ['QA Lead joined 3 Nov', 'QA Lead (joined 3 Nov)', 'QA Lead [new]', 'JR2', 'the new QA lead for the payments team']) {
        const r = await a['propose-alias']({ caseId: c.id, alias, rationale: 'directory row' }, ctx());
        expect(r, alias).toMatchObject({ error: expect.stringMatching(/bare/i) });
      }
      expect(((await a['propose-alias']({ caseId: c.id, alias: 'QA Lead joined 3 Nov', rationale: 'r' }, ctx())) as { error: string }).error)
        .toMatch(/without dates, numbers, brackets/i);
      expect(await listProposals(kvs, c.id)).toEqual([]);
    });

    it('accepts role titles as colleagues write them, and initials', async () => {
      const { kvs, a, c } = await setup();
      for (const alias of ['QA lead', 'the new QA lead', 'JR', 'J.R.', "O'Neil-Smith"]) {
        expect(await a['propose-alias']({ caseId: c.id, alias, rationale: 'r' }, ctx()), alias).toMatchObject({ status: 'pending' });
      }
      expect((await listProposals(kvs, c.id)).map((p) => p.payload.alias).sort()).toEqual(['J.R.', 'JR', "O'Neil-Smith", 'QA lead', 'the new QA lead']);
    });
  });
});
