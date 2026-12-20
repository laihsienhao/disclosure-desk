import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { addCasePeople, decide, getItemView, setPolicy, type ReviewDeps } from '../../src/services/review';
import type { ConfluenceApi } from '../../src/confluenceApi';
import type { AdfNode, Span } from '../../src/engine/types';
import { flattenAdf } from '../../src/engine/adf';
import { detectSpans } from '../../src/engine/detect';
import { redactionSet } from '../../src/engine/policy';
import { COMMENTS } from '../../src/sample/fixtures';
import { createCase, updateCase } from '../../src/store/cases';
import { upsertItem } from '../../src/store/items';
import { listAudit } from '../../src/store/audit';
import { loadCasePeople, loadExtraPeople, loadKnownPeople, saveKnownPeople } from '../../src/store/people';
import { extraPeopleKey } from '../../src/store/keys';
import { isPackStale } from '../../src/store/stale';
import type { Item } from '../../src/store/types';
import { PAGES, SAMPLE_COLLEAGUES, SAMPLE_SUBJECT } from '../../src/sample/fixtures';
import { loadSample, type SampleApi } from '../../src/sample/loader';
import { memoryKvs } from '../store/memoryKvs';

const NOW = '2026-12-20T12:00:00.000Z';
const answerKey = JSON.parse(readFileSync(new URL('../../../fixtures/acme/answer-key.json', import.meta.url), 'utf8')) as { knownPeople: string[] };
const page = (file: string): AdfNode => PAGES.find((p) => p.file === file)!.adf;
const { accountId: _fictional, ...subject } = SAMPLE_SUBJECT;

/** A sample-like case: the search finished (harvested set saved) but found no people: app-authored pages, no surviving mentions. */
async function sampleLike(file: string) {
  const kvs = memoryKvs();
  await createCase(kvs, { id: 'c1', ownerAccountId: 'acc-owner', subject: { ...subject, matchMentionsByName: true }, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, status: 'reviewing', policy: { discloseStaffNames: false } });
  const item: Item = { caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'T', pinnedVersion: 2, createdAfterRequest: false, reasons: ['author'], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [] };
  await upsertItem(kvs, item);
  await saveKnownPeople(kvs, 'c1', []);
  const api: ConfluenceApi = {
    async search() { throw new Error('n/a'); }, async versionsAt() { throw new Error('n/a'); },
    async canRead() { return 'ok'; }, async listSpacesAsUser() { return []; }, async listSpacesAsApp() { return []; },
    async getBody(_ref, version) { return { adf: page(file), version: version ?? 2 }; },
  };
  const deps: ReviewDeps = { kvs, api, now: () => NOW };
  return { kvs, deps };
}
async function view(deps: ReviewDeps) {
  const v = await getItemView('c1', '100', deps);
  if ('notVisible' in v) throw new Error('unexpected');
  const text = v.flat.text;
  return { v, redacted: v.redact.map((s: Span) => text.slice(s.start, s.end)), text };
}

describe('known people added to the case (sample colleagues)', () => {
  it('SAMPLE_COLLEAGUES is the answer key list and holds none of the subject\'s names', () => {
    expect([...SAMPLE_COLLEAGUES]).toEqual(answerKey.knownPeople);
    const own = [...SAMPLE_SUBJECT.fullNames, ...SAMPLE_SUBJECT.aliases, SAMPLE_SUBJECT.firstName ?? ''].map((n) => n.toLowerCase());
    expect(SAMPLE_COLLEAGUES.some((n) => own.includes(n.toLowerCase()))).toBe(false);
  });

  it('without them, plain-text colleague names stay visible (the live bug); with them, they are redacted; staff names on shows them', async () => {
    const { kvs, deps } = await sampleLike('01-team-directory.adf.json');
    const before = await view(deps);
    expect(before.text).toContain('Sam Patel');
    expect(before.redacted).not.toContain('Sam Patel');
    expect(before.redacted).toContain('sam.patel@example.com'); // contact details were always caught

    const r = await addCasePeople('c1', [...SAMPLE_COLLEAGUES], 'acc-admin', deps);
    expect(r.added).toEqual([...SAMPLE_COLLEAGUES]);
    const after = await view(deps);
    for (const n of ['Sam Patel', 'Megan Doherty', 'Kwame Mensah', 'Tom Hadley', 'Tom Nowak', 'Siobhan Byrne']) expect(after.redacted).toContain(n);
    for (const own of ['Jordan Rivers', 'jordan.rivers@example.com', 'E-10442']) {
      expect(after.text).toContain(own);
      expect(after.redacted).not.toContain(own);
    }
    expect(after.v.peopleIncomplete).toBeUndefined();

    await setPolicy('c1', { discloseStaffNames: true }, 'acc-admin', deps);
    const shown = await view(deps);
    expect(shown.redacted).not.toContain('Sam Patel');
    expect(shown.redacted).toContain('sam.patel@example.com');
    expect(await loadKnownPeople(kvs, 'c1')).toEqual([]); // the harvested set is untouched
  });

  it('decoy page: "Jordan" stays subject_ambiguous (never redacted as a third party); other colleagues are redacted', async () => {
    const { deps } = await sampleLike('09-finance-month-end-close.adf.json');
    await addCasePeople('c1', [...SAMPLE_COLLEAGUES], 'acc-admin', deps);
    const { v, redacted, text } = await view(deps);
    const jordans = v.spans.filter((s) => /jordan/i.test(text.slice(s.start, s.end)));
    expect(jordans.length).toBeGreaterThan(0);
    expect(jordans.every((s) => s.type === 'subject_ambiguous')).toBe(true);
    expect(redacted.some((t) => /jordan/i.test(t))).toBe(false);
    expect(redacted).toContain('Kate Simmons');
    expect(redacted).toContain('Chris Walker');
  });

  it('extra names alone do not satisfy the people-list gate: never-searched cases stay blocked', async () => {
    const { kvs, deps } = await sampleLike('01-team-directory.adf.json');
    await kvs.delete('people:c1:all');
    await addCasePeople('c1', ['Sam Patel'], 'acc-admin', deps);
    expect(await loadCasePeople(kvs, 'c1')).toEqual({ names: ['Sam Patel'], incomplete: true });
    const { v, redacted } = await view(deps);
    expect(v.peopleIncomplete).toBe(true);
    expect(redacted).toContain('Sam Patel');
    await expect(decide('c1', '100', 'disclose', undefined, 'acc-admin', deps)).rejects.toThrow(/other people in this case is incomplete/);
  });

  it('validates, refuses the subject\'s own names, is idempotent, audits additions, and marks a built pack stale', async () => {
    const { kvs, deps } = await sampleLike('01-team-directory.adf.json');
    await expect(addCasePeople('c1', 'Sam Patel', 'u1', deps)).rejects.toThrow(/list/);
    await expect(addCasePeople('c1', ['  '], 'u1', deps)).rejects.toThrow(/at least one/);
    await expect(addCasePeople('c1', ['jordan rivers'], 'u1', deps)).rejects.toThrow(/requester's own/);
    await expect(addCasePeople('c1', ['Jordan'], 'u1', deps)).rejects.toThrow(/requester's own/);
    await expect(addCasePeople('c1', ['x'.repeat(121)], 'u1', deps)).rejects.toThrow(/at most 120/);
    await updateCase(kvs, 'c1', { status: 'pack-built', packBuiltAt: '2026-12-19T00:00:00.000Z' });
    expect((await addCasePeople('c1', ['Sam  Patel', 'sam patel'], 'u1', deps)).added).toEqual(['Sam Patel']);
    expect((await addCasePeople('c1', ['SAM PATEL'], 'u1', deps)).added).toEqual([]);
    const audits = (await listAudit(kvs, 'c1')).filter((a) => a.what === 'known people added');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ who: 'u1', after: ['Sam Patel'] });
    expect(await isPackStale(kvs, 'c1', '2026-12-19T00:00:00.000Z')).toBe(true);
    await updateCase(kvs, 'c1', { status: 'closed' });
    await expect(addCasePeople('c1', ['Chris Walker'], 'u1', deps)).rejects.toThrow(/closed/);
  });
});

describe('adding a name never un-redacts', () => {
  const redactedChars = (adf: AdfNode, knownPeople: string[]) => {
    const flat = flattenAdf(adf);
    const set = new Set<number>();
    for (const sp of redactionSet(detectSpans(flat, subject, { knownPeople, idPatterns: ['E-\\d{5}'] }), { discloseStaffNames: false }, [])) for (let i = sp.start; i < sp.end; i++) set.add(i);
    return set;
  };
  // Grow the list one name at a time, including same-first-name colleagues and a decoy Jordan.
  const steps = [...SAMPLE_COLLEAGUES, 'Sam Okoro', 'Megan Shah', 'Jordan Blake', 'Kate Lee'];
  const docs = [...PAGES.map((p) => ({ id: p.file, adf: p.adf })), ...COMMENTS.map((c, i) => ({ id: `comment ${i}`, adf: c.adf }))];

  it('on every sample page and comment, each added name keeps every redacted character redacted', () => {
    for (const d of docs) {
      let prev = redactedChars(d.adf, []);
      for (let k = 1; k <= steps.length; k++) {
        const next = redactedChars(d.adf, steps.slice(0, k));
        const lost = [...prev].filter((i) => !next.has(i));
        expect(lost, `${d.id} after adding ${steps[k - 1]}`).toEqual([]);
        prev = next;
      }
    }
  });

  it('with Sam Patel and Sam Okoro both known, a standalone "Sam" is redacted', async () => {
    const flat = { text: 'Sam said the build was green.', mentions: [] };
    const types = (kp: string[]) => detectSpans(flat, subject, { knownPeople: kp, idPatterns: [] }).map((x) => [flat.text.slice(x.start, x.end), x.type]);
    expect(types(['Sam Patel'])).toEqual([['Sam', 'tp_name']]);
    expect(types(['Sam Patel', 'Sam Okoro'])).toEqual([['Sam', 'tp_name']]);
  });
});

describe('the subject\'s name parts cannot be added', () => {
  it('refuses the surname, any case, reordered names, and single words', async () => {
    const { deps, kvs } = await sampleLike('01-team-directory.adf.json');
    for (const n of ['Rivers', 'rivers', 'RIVERS', 'Rivers Jordan', 'jordan  rivers']) await expect(addCasePeople('c1', [n], 'u1', deps)).rejects.toThrow(/requester's own names, or part of one/);
    await expect(addCasePeople('c1', ['Sam'], 'u1', deps)).rejects.toThrow(/full name/);
    await expect(addCasePeople('c1', ['Sam Patel', 'Rivers'], 'u1', deps)).rejects.toThrow(/part of one/);
    expect(await loadExtraPeople(kvs, 'c1')).toEqual([]); // nothing from a refused batch is stored
    expect((await addCasePeople('c1', ['Rivers Patel'], 'u1', deps)).added).toEqual(['Rivers Patel']); // not ALL tokens are the subject's
  });

  it('even if such a name reached the list, the subject\'s surname is never redacted as a third party', async () => {
    const flat = { text: 'Rivers was late.', mentions: [] };
    expect(detectSpans(flat, subject, { knownPeople: ['Rivers'], idPatterns: [] }).filter((x) => x.type === 'tp_name')).toEqual([]);
  });
});

describe('loadSample seeds the colleagues', () => {
  function fakeSampleApi(): SampleApi {
    let n = 100;
    const pages: Array<{ id: string; spaceId: string; title: string }> = [];
    return {
      async getSpace(key) { return key === 'HR' ? { id: 'S1' } : undefined; },
      async findPage(spaceId, title) { return pages.find((p) => p.spaceId === spaceId && p.title === title)?.id; },
      async createPage(p) { const id = String(++n); pages.push({ id, spaceId: p.spaceId, title: p.title }); return { id }; },
      async createFooterComment() { /* not needed */ },
      async searchIds() { return []; },
    };
  }

  it('adds them to a new sample case, backfills an existing one on Load sample again, and is idempotent', async () => {
    const kvs = memoryKvs();
    const api = fakeSampleApi();
    const deps = { api, kvs, now: () => new Date(NOW) };
    const r = await loadSample('HR', { accountId: 'acc-admin' }, deps);
    if (!r.done) throw new Error('expected done');
    expect(await loadExtraPeople(kvs, r.caseId)).toEqual([...SAMPLE_COLLEAGUES]);
    // A sample case loaded before this fix has no extra names: loading again backfills them.
    await kvs.delete(extraPeopleKey(r.caseId));
    const again = await loadSample('HR', { accountId: 'acc-admin' }, deps);
    if (!again.done) throw new Error('expected done');
    expect(again.caseId).toBe(r.caseId);
    expect(await loadExtraPeople(kvs, r.caseId)).toEqual([...SAMPLE_COLLEAGUES]);
    await loadSample('HR', { accountId: 'acc-admin' }, deps);
    expect(await loadExtraPeople(kvs, r.caseId)).toEqual([...SAMPLE_COLLEAGUES]);
    expect((await listAudit(kvs, r.caseId)).filter((a) => a.what === 'known people added')).toHaveLength(2);
  });
});
