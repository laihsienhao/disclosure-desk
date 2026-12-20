import { describe, it, expect } from 'vitest';
import { runSearch, buildKnownPeople, BATCH_SIZE, FIRST_NAME_CAP, ITEM_BUDGET_BYTES, PAGES_PER_CALL, type SearchDeps, type SearchProgress } from '../../src/services/search';
import { loadSpans } from '../../src/store/spans';
import { deleteCaseData } from '../../src/store/cases';
import type { ConfluenceApi, ContentRef, SearchHit } from '../../src/confluenceApi';
import { ShapeError } from '../../src/confluenceApi';
import { ATTACHMENTS_NOTE, planQueries } from '../../src/engine/cql';
import { flattenAdf } from '../../src/engine/adf';
import { specialCategoryHints } from '../../src/engine/detect';
import type { AdfNode, SubjectProfile } from '../../src/engine/types';
import { createCase, getCase, updateCase } from '../../src/store/cases';
import { getItem, listItems, saveItem } from '../../src/store/items';
import { listSearchRuns } from '../../src/store/searchRuns';
import { isPackStale } from '../../src/store/stale';
import type { KvsLike } from '../../src/store/kvs';
import { addExtraPeople } from '../../src/store/people';
import { memoryKvs } from '../store/memoryKvs';

// ---------- helpers ----------
const SUBJ = 'acc-subject';
const subject: SubjectProfile = {
  accountId: SUBJ,
  fullNames: ['Jordan Rivers'],
  aliases: [],
  emails: ['jordan.rivers@example.com'],
  ids: [],
  firstName: 'Jordan',
};
const plan = planQueries(subject);
const Q = {
  mention: plan.find((p) => p.kind === 'mention')!.cql,
  creator: plan.find((p) => p.kind === 'creator')!.cql,
  contributor: plan.find((p) => p.kind === 'contributor')!.cql,
  name: plan.find((p) => p.term === 'Jordan Rivers')!.cql,
  email: plan.find((p) => p.term === 'jordan.rivers@example.com')!.cql,
};
const firstNameCql = (spaces: string[]) => planQueries(subject, { firstNameSpaces: spaces }).find((p) => p.kind === 'firstName')!.cql;

const t = (text: string): AdfNode => ({ type: 'text', text });
const m = (id: string, text: string): AdfNode => ({ type: 'mention', attrs: { id, text } });
const doc = (...inline: AdfNode[]): AdfNode => ({ type: 'doc', content: [{ type: 'paragraph', content: inline }] });
const hit = (contentId: string, spaceKey = 'ENG', extra: Partial<SearchHit> = {}): SearchHit => ({ contentId, type: 'page', spaceKey, title: `Title ${contentId}`, ...extra });

interface FakeContent { versions?: { number: number; when: string }[]; body?: AdfNode | ((v: number) => AdfNode); error?: Error; versionsError?: Error; bodyError?: Error }
interface FakeOpts { results?: Record<string, (SearchHit[] | 'empty')[] | SearchHit[]>; contents?: Record<string, FakeContent>; userSpaces?: string[]; appSpaces?: string[] }

function fakeApi(o: FakeOpts) {
  const calls = { search: [] as string[], getBody: [] as { ref: ContentRef; version?: number }[], versionsAt: [] as string[] };
  const pagesFor = (cql: string): SearchHit[][] => {
    const r = o.results?.[cql];
    if (!r) return [[]];
    if (r.length > 0 && (Array.isArray(r[0]) || r[0] === 'empty')) return (r as (SearchHit[] | 'empty')[]).map((p) => (p === 'empty' ? [] : p));
    const flat = r as SearchHit[];
    const pages: SearchHit[][] = [];
    for (let i = 0; i < flat.length; i += 50) pages.push(flat.slice(i, i + 50));
    return pages.length ? pages : [[]];
  };
  const content = (id: string): FakeContent => o.contents?.[id] ?? {};
  const api: ConfluenceApi = {
    async search(cql, cursor) {
      calls.search.push(cql);
      const pages = pagesFor(cql);
      const i = cursor ? Number(cursor) : 0;
      return { results: pages[i] ?? [], next: i + 1 < pages.length ? String(i + 1) : undefined };
    },
    async getBody(ref, version) {
      calls.getBody.push({ ref, version });
      const c = content(ref.contentId);
      if (c.error) throw c.error;
      if (c.bodyError) throw c.bodyError;
      const versions = c.versions ?? [{ number: 1, when: '2026-11-01T10:00:00.000Z' }];
      const v = version ?? Math.max(...versions.map((x) => x.number));
      const b = c.body ?? doc(t('nothing relevant'));
      return { adf: typeof b === 'function' ? b(v) : b, version: v };
    },
    async versionsAt(ref) {
      calls.versionsAt.push(ref.contentId);
      const c = content(ref.contentId);
      if (c.error) throw c.error;
      if (c.versionsError) throw c.versionsError;
      return c.versions ?? [{ number: 1, when: '2026-11-01T10:00:00.000Z' }];
    },
    async canRead() { return 'ok' as const; },
    async listSpacesAsUser() { return o.userSpaces ?? ['ENG']; },
    async listSpacesAsApp() { return o.appSpaces ?? ['ENG']; },
  };
  return { api, calls };
}

async function newCase(kvs: KvsLike, s: SubjectProfile = subject) {
  return createCase(kvs, { id: 'c1', ownerAccountId: 'owner', subject: s, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, policy: { discloseStaffNames: true } });
}

async function runAll(caseId: string, by: string, deps: SearchDeps) {
  const steps: SearchProgress[] = [];
  let p = await runSearch(caseId, by, deps);
  steps.push(p);
  let guard = 0;
  while (!p.done) {
    if (++guard > 1000) throw new Error('runaway');
    p = await runSearch(caseId, by, deps, p.cursor);
    steps.push(p);
  }
  return { steps, run: p.run };
}

// ---------- tests ----------
describe('query passes', () => {
  it('runs every planned query except first-name, then first-name only in spaces with hits', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api, calls } = fakeApi({ results: { [Q.name]: [hit('1', 'ENG')], [Q.email]: [hit('2', 'HR')] } });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    const firstPass = plan.filter((p) => p.kind !== 'firstName').map((p) => p.cql);
    expect(calls.search.slice(0, firstPass.length)).toEqual(firstPass);
    expect(calls.search.slice(firstPass.length)).toEqual([firstNameCql(['ENG', 'HR'])]);
    expect(run.queries.map((q) => q.cql)).toEqual([...firstPass, firstNameCql(['ENG', 'HR'])]);
    expect(run.queries.find((q) => q.cql === Q.name)!.hits).toBe(1);
    expect(run.byAccountId).toBe('u1');
    expect(run.note).toMatch(/first-name search limited to spaces where full-name, alias, email or ID searches found hits/i);
    expect(run.note).not.toMatch(/confirmed/i);
    expect(run.note).toContain('ENG');
    expect(run.note).toContain('HR');
  });

  it('every run notes that attachments are not searched or read', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({ results: {} });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    expect(run.note).toContain(ATTACHMENTS_NOTE);
    expect(ATTACHMENTS_NOTE).toMatch(/attachments are not searched or read/i);
  });

  it('caps the first-name pass at 200 results and records capped', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const many = Array.from({ length: 260 }, (_, i) => hit(`9${i}`, 'ENG'));
    const { api } = fakeApi({ results: { [Q.name]: [hit('1', 'ENG')], [firstNameCql(['ENG'])]: many } });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    const fq = run.queries.find((q) => q.cql === firstNameCql(['ENG']))!;
    expect(FIRST_NAME_CAP).toBe(200);
    expect(fq.hits).toBe(200);
    expect(fq.capped).toBe(true);
    expect(run.note).toMatch(/capped at 200/);
    expect((await listItems(kvs, 'c1')).length).toBe(201);
    const fn = await getItem(kvs, 'c1', '90');
    expect(fn!.reasons).toEqual(['firstName:Jordan']);
  });

  it('does not run first-name search when no space had hits, and says so in the note', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api, calls } = fakeApi({});
    const { run } = await runAll('c1', 'u1', { kvs, api });
    expect(calls.search.some((c) => c.includes('space in'))).toBe(false);
    expect(run.note).toMatch(/first-name search not run/i);
  });

  it('follows next past an empty page', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({ results: { [Q.name]: ['empty', [hit('5')]] } });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    expect(run.queries.find((q) => q.cql === Q.name)!.hits).toBe(1);
    expect(await getItem(kvs, 'c1', '5')).toBeDefined();
  });

  it('a query error aborts the run without changing the case status', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({});
    api.search = async () => { throw new Error('boom'); };
    await expect(runSearch('c1', 'u1', { kvs, api })).rejects.toThrow('boom');
    expect((await getCase(kvs, 'c1'))!.status).toBe('open');
  });
});

describe('first-name scope', () => {
  it('uses only spaces of text hits (full name, alias, email, ID), not structured-only hits', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api, calls } = fakeApi({ results: { [Q.creator]: [hit('1', 'OPS')], [Q.name]: [hit('2', 'ENG')] } });
    await runAll('c1', 'u1', { kvs, api });
    expect(calls.search).toContain(firstNameCql(['ENG']));
    expect(calls.search.some((c) => c.includes('"OPS"'))).toBe(false);
  });
});

describe('resumable query phase', () => {
  it('runs at most one query per call, never re-runs a finished query, and ends with the full hit set', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const f = fakeApi({ results: { [Q.mention]: [hit('1')], [Q.creator]: [hit('2')], [Q.name]: [hit('1'), hit('3')], [Q.email]: [hit('4', 'HR')] } });
    const perCall: string[][] = [];
    let p = await runSearch('c1', 'u1', { kvs, api: f.api });
    perCall.push([...f.calls.search]);
    while (!p.done) {
      const n = f.calls.search.length;
      p = await runSearch('c1', 'u1', { kvs, api: f.api }, p.cursor);
      perCall.push(f.calls.search.slice(n));
    }
    const queryCalls = perCall.filter((c) => c.length > 0);
    expect(queryCalls.length).toBe(6); // 5 first-pass queries + first-name
    expect(queryCalls.every((c) => new Set(c).size === 1)).toBe(true);
    expect(new Set(f.calls.search).size).toBe(f.calls.search.length); // each single-page query called once
    expect((await listItems(kvs, 'c1')).map((i) => i.contentId).sort()).toEqual(['1', '2', '3', '4']);
    expect((await getItem(kvs, 'c1', '1'))!.reasons.sort()).toEqual([`text:${SUBJ}`, 'text:Jordan Rivers'].sort());
  });

  it('splits a long query across calls and resumes from the saved search cursor', async () => {
    const kvs = memoryKvs();
    await newCase(kvs, { ...subject, accountId: undefined, emails: [], firstName: undefined });
    const many = Array.from({ length: 50 * (PAGES_PER_CALL + 3) }, (_, i) => hit(String(1000 + i)));
    const searched: (string | undefined)[] = [];
    const f = fakeApi({ results: { [Q.name]: many } });
    const inner = f.api.search.bind(f.api);
    f.api.search = async (cql, cursor) => { searched.push(cursor); return inner(cql, cursor); };
    const first = await runSearch('c1', 'u1', { kvs, api: f.api });
    expect(first.done).toBe(false);
    expect(searched.length).toBe(PAGES_PER_CALL);
    const { run } = await (async () => { let p = first; while (!p.done) p = await runSearch('c1', 'u1', { kvs, api: f.api }, p.cursor); return { run: p.run }; })();
    expect(searched).toEqual([undefined, ...Array.from({ length: PAGES_PER_CALL + 2 }, (_, i) => String(i + 1))]);
    expect(run.queries).toEqual([{ cql: Q.name, hits: many.length }]);
    expect((await listItems(kvs, 'c1')).length).toBe(many.length);
  });

  it('a query error on a later call leaves progress intact; retrying the cursor resumes', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const f = fakeApi({ results: { [Q.name]: [hit('1')] } });
    const inner = f.api.search.bind(f.api);
    let failOnce = true;
    f.api.search = async (cql, cursor) => {
      if (cql === Q.contributor && failOnce) { failOnce = false; throw new Error('timeout'); }
      return inner(cql, cursor);
    };
    let p = await runSearch('c1', 'u1', { kvs, api: f.api });
    p = await runSearch('c1', 'u1', { kvs, api: f.api }, (p as { cursor: string }).cursor);
    const cursor = (p as { cursor: string }).cursor;
    await expect(runSearch('c1', 'u1', { kvs, api: f.api }, cursor)).rejects.toThrow('timeout');
    p = await runSearch('c1', 'u1', { kvs, api: f.api }, cursor);
    while (!p.done) p = await runSearch('c1', 'u1', { kvs, api: f.api }, p.cursor);
    expect(f.calls.search.filter((c) => c === Q.mention).length).toBe(1);
    expect(p.run.queries.map((q) => q.cql).slice(0, 3)).toEqual([Q.mention, Q.creator, Q.contributor]);
    expect(await getItem(kvs, 'c1', '1')).toBeDefined();
  });
});

describe('pinning', () => {
  it('pins to the latest version on or before receivedOn and reads the body at that version', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api, calls } = fakeApi({
      results: { [Q.name]: [hit('1')] },
      contents: { '1': { versions: [
        { number: 3, when: '2026-12-05T09:00:00.000Z' },
        { number: 1, when: '2026-11-01T09:00:00.000Z' },
        { number: 2, when: '2026-12-01T23:59:00.000Z' },
      ] } },
    });
    await runAll('c1', 'u1', { kvs, api });
    const it1 = (await getItem(kvs, 'c1', '1'))!;
    expect(it1.pinnedVersion).toBe(2);
    expect(it1.createdAfterRequest).toBe(false);
    expect(calls.getBody.filter((c) => c.ref.contentId === '1').every((c) => c.version === 2)).toBe(true);
  });

  it('content created after the request is pinned to the current version and flagged', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({
      results: { [Q.name]: [hit('1')] },
      contents: { '1': { versions: [{ number: 1, when: '2026-12-03T09:00:00.000Z' }, { number: 2, when: '2026-12-04T09:00:00.000Z' }] } },
    });
    await runAll('c1', 'u1', { kvs, api });
    const it1 = (await getItem(kvs, 'c1', '1'))!;
    expect(it1.pinnedVersion).toBe(2);
    expect(it1.createdAfterRequest).toBe(true);
  });
});

describe('reasons', () => {
  it('a mention hit is "mentioned" only if the pinned ADF has a mention of the accountId', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({
      results: { [Q.mention]: [hit('1'), hit('2')], [Q.creator]: [hit('1')], [Q.contributor]: [hit('1')], [Q.name]: [hit('1')] },
      contents: {
        '1': { body: doc(t('Hello '), m(SUBJ, '@Jordan Rivers')) },
        '2': { body: doc(t('Only a mention of someone else '), m('acc-other', '@Sam Patel')) },
      },
    });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    const i2 = (await getItem(kvs, 'c1', '2'))!;
    expect(i1.reasons.sort()).toEqual(['author', 'contributor', 'mentioned', 'text:Jordan Rivers'].sort());
    expect(i2.reasons).toEqual([`text:${SUBJ}`]);
    expect((await listItems(kvs, 'c1')).length).toBe(2); // stored once despite four queries
  });
});

describe('items without highlights', () => {
  it('an item with zero detected spans is still stored, with spans []', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    // CQL matched text inside a macro we do not flatten: flattened text has no subject span.
    const macro: AdfNode = { type: 'doc', content: [{ type: 'extension', attrs: { extensionKey: 'jira', parameters: { q: 'Jordan Rivers' } } }] };
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] }, contents: { '1': { body: macro } } });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(i1).toBeDefined();
    expect(i1.spans).toEqual([]);
    expect(i1.reasons).toEqual(['text:Jordan Rivers']);
    expect(i1.decision).toBe('unreviewed');
    expect(run.newItems).toBe(1);
  });

  it('an item whose body cannot be read is stored for manual review, never dropped', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({ results: { [Q.name]: [hit('1', 'ENG', { version: 7 })] }, contents: { '1': { error: new Error('HTTP 500') } } });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(i1.spans).toEqual([]);
    expect(i1.needsManualReview).toBe(true);
    expect(i1.manualReviewReason).toMatch(/HTTP 500/);
    expect(i1.pinError).toMatch(/HTTP 500/);
    expect(i1.pinnedVersion).toBe(0); // explicitly unpinned, never a guess at the current version
    expect(i1.createdAfterRequest).toBe(false);
  });

  it('a failed version lookup is retried on the next run and pinned to the request-time version', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const contents: Record<string, FakeContent> = { '1': { versionsError: new Error('HTTP 503') } };
    const f = fakeApi({ results: { [Q.name]: [hit('1', 'ENG', { version: 3 })] }, contents });
    await runAll('c1', 'u1', { kvs, api: f.api });
    const before = (await getItem(kvs, 'c1', '1'))!;
    expect(before.pinnedVersion).toBe(0);
    await saveItem(kvs, { ...before, decision: 'withhold', withholdReason: 'x' });
    contents['1'] = { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }, { number: 2, when: '2026-11-20T00:00:00.000Z' }, { number: 3, when: '2026-12-10T00:00:00.000Z' }], body: (v) => doc(t(`Jordan Rivers v${v}`)) };
    const { run } = await runAll('c1', 'u1', { kvs, api: f.api });
    const after = (await getItem(kvs, 'c1', '1'))!;
    expect(after.pinnedVersion).toBe(2);
    expect(after.createdAfterRequest).toBe(false);
    expect(after.pinError).toBeUndefined();
    expect(after.needsManualReview).toBeUndefined();
    expect(after.manualReviewReason).toBeUndefined();
    expect(after.spans.map((sp) => sp.type)).toEqual(['subject']);
    expect(after.decision).toBe('withhold');
    expect(run.newItems).toBe(0);
    expect((await listItems(kvs, 'c1')).length).toBe(1);
  });

  it('a failed body read keeps the pin, and is retried and cleared on the next run', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const versions = [{ number: 1, when: '2026-11-01T00:00:00.000Z' }, { number: 2, when: '2026-12-10T00:00:00.000Z' }];
    const contents: Record<string, FakeContent> = { '1': { versions, bodyError: new Error('HTTP 502') } };
    const f = fakeApi({ results: { [Q.name]: [hit('1')] }, contents });
    await runAll('c1', 'u1', { kvs, api: f.api });
    const before = (await getItem(kvs, 'c1', '1'))!;
    expect(before.pinnedVersion).toBe(1);
    expect(before.readError).toMatch(/HTTP 502/);
    expect(before.needsManualReview).toBe(true);
    contents['1'] = { versions, body: (v) => doc(t(`Jordan Rivers v${v}`)) };
    f.calls.getBody.length = 0;
    await runAll('c1', 'u1', { kvs, api: f.api });
    const after = (await getItem(kvs, 'c1', '1'))!;
    expect(f.calls.getBody.map((c) => c.version)).toEqual([1]);
    expect(after.pinnedVersion).toBe(1);
    expect(after.readError).toBeUndefined();
    expect(after.needsManualReview).toBeUndefined();
    expect(after.spans.length).toBe(1);
  });
});

describe('re-runs', () => {
  it('does not duplicate items; pinned versions and decisions are unchanged; reasons merge', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const contents: Record<string, FakeContent> = { '1': { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }], body: doc(t('Jordan Rivers here')) } };
    const results: FakeOpts['results'] = { [Q.name]: [hit('1')] };
    const f = fakeApi({ results, contents });
    await runAll('c1', 'u1', { kvs, api: f.api });
    const first = (await getItem(kvs, 'c1', '1'))!;
    await saveItem(kvs, { ...first, decision: 'disclose', overrides: [{ start: 0, end: 6, action: 'reveal' }] });

    // Content edited after the first run, and now also matched by email.
    contents['1'] = { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }, { number: 2, when: '2026-12-02T00:00:00.000Z' }], body: doc(t('changed')) };
    results[Q.email] = [hit('1')];
    const { run } = await runAll('c1', 'u2', { kvs, api: f.api });
    const after = (await getItem(kvs, 'c1', '1'))!;
    expect((await listItems(kvs, 'c1')).length).toBe(1);
    expect(after.pinnedVersion).toBe(1);
    expect(after.decision).toBe('disclose');
    expect(after.overrides).toEqual([{ start: 0, end: 6, action: 'reveal' }]);
    expect(after.spans).toEqual(first.spans);
    expect(after.reasons.sort()).toEqual(['text:Jordan Rivers', 'text:jordan.rivers@example.com'].sort());
    expect(run.newItems).toBe(0);
    expect((await listSearchRuns(kvs, 'c1')).length).toBe(2);
  });
});

describe('re-run mention verification', () => {
  it('a new mention hit on an existing item is verified against the pinned version, not the current one', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const contents: Record<string, FakeContent> = { '1': { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }], body: doc(t('Jordan Rivers')) } };
    const results: FakeOpts['results'] = { [Q.name]: [hit('1')] };
    const f = fakeApi({ results, contents });
    await runAll('c1', 'u1', { kvs, api: f.api });
    // v2 (after the request) adds the mention; v1 does not have it.
    contents['1'] = { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }, { number: 2, when: '2026-12-05T00:00:00.000Z' }], body: (v) => (v === 2 ? doc(m(SUBJ, '@Jordan')) : doc(t('Jordan Rivers'))) };
    results[Q.mention] = [hit('1')];
    f.calls.getBody.length = 0;
    await runAll('c1', 'u1', { kvs, api: f.api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(f.calls.getBody.map((c) => c.version)).toEqual([1]);
    expect(i1.reasons.sort()).toEqual([`text:${SUBJ}`, 'text:Jordan Rivers'].sort());
    expect(i1.pinnedVersion).toBe(1);
  });
});

describe('coverage, status, hints, known people', () => {
  it('gapSpaces = app spaces minus user spaces', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({ userSpaces: ['ENG', 'HR'], appSpaces: ['ENG', 'HR', 'LEGAL', 'EXEC'] });
    const { run } = await runAll('c1', 'u1', { kvs, api });
    expect(run.coverage.searchedSpaces).toEqual(['ENG', 'HR']);
    expect(run.coverage.gapSpaces).toEqual(['EXEC', 'LEGAL']);
    expect(run.coverage.outOfScope).toEqual([]);
  });

  it('moves the case open -> searching during the run -> reviewing after', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const hits = Array.from({ length: 3 }, (_, i) => hit(String(i + 1)));
    const { api } = fakeApi({ results: { [Q.name]: hits } });
    const first = await runSearch('c1', 'u1', { kvs, api });
    expect(first.done).toBe(false);
    expect((await getCase(kvs, 'c1'))!.status).toBe('searching');
    let p = first;
    while (!p.done) p = await runSearch('c1', 'u1', { kvs, api }, p.cursor);
    expect((await getCase(kvs, 'c1'))!.status).toBe('reviewing');
  });

  it('a re-run after the pack was built keeps the status and marks the pack stale when items are new', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    await updateCase(kvs, 'c1', { status: 'pack-built' });
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] } });
    await runAll('c1', 'u1', { kvs, api });
    const c = (await getCase(kvs, 'c1'))!;
    expect(c.status).toBe('pack-built');
    expect(await isPackStale(kvs, 'c1', '2000-01-01T00:00:00.000Z')).toBe(true);
  });

  it('refuses to search a closed or missing case', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    await updateCase(kvs, 'c1', { status: 'closed' });
    const { api } = fakeApi({});
    await expect(runSearch('c1', 'u1', { kvs, api })).rejects.toThrow(/closed/);
    await expect(runSearch('nope', 'u1', { kvs, api })).rejects.toThrow(/not found/);
  });

  it('fills specialHints from specialCategoryHints(flat.text)', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const body = doc(t('Jordan Rivers is on sick leave; dietary needs: vegan.'));
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] }, contents: { '1': { body } } });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(i1.specialHints).toEqual(specialCategoryHints(flattenAdf(body).text));
    expect(i1.specialHints.length).toBeGreaterThan(0);
  });

  it('known people come from hit contributors and mention names, never the subject', () => {
    const people = buildKnownPeople(
      [
        { accountId: 'a1', displayName: 'Sam Patel' },
        { accountId: SUBJ, displayName: 'J. Rivers (Ops)' },
        { accountId: 'a9', displayName: 'jordan rivers' },
        { displayName: 'Jordan' },
        { accountId: 'a2', displayName: '@Priya Shah' },
        { accountId: 'a1', displayName: 'Sam Patel' },
        { accountId: 'a3', displayName: '  ' },
      ],
      subject,
    );
    expect(people).toEqual(['Sam Patel', 'Priya Shah']);
  });

  it('uses contributors from the hits as known people when detecting', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const body = doc(t('Jordan Rivers met Sam Patel.'));
    const { api } = fakeApi({
      results: { [Q.name]: [hit('1', 'ENG', { people: [{ accountId: 'a1', displayName: 'Sam Patel' }, { accountId: SUBJ, displayName: 'Jordan Rivers' }] })] },
      contents: { '1': { body } },
    });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    const text = flattenAdf(body).text;
    expect(i1.spans.map((s) => [text.slice(s.start, s.end), s.type])).toEqual([['Jordan Rivers', 'subject'], ['Sam Patel', 'tp_name']]);
  });
});

describe('names added to the case', () => {
  it('are used when detecting during the run, but are not written into the harvested set', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    await addExtraPeople(kvs, 'c1', ['Sam Patel']);
    const body = doc(t('Jordan Rivers met Sam Patel.'));
    const { api } = fakeApi({ results: { [Q.name]: [hit('1', 'ENG')] }, contents: { '1': { body } } });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    const text = flattenAdf(body).text;
    expect(i1.spans.map((s) => [text.slice(s.start, s.end), s.type])).toEqual([['Jordan Rivers', 'subject'], ['Sam Patel', 'tp_name']]);
    expect(await kvs.get('people:c1:all')).toEqual([]);
  });
});

describe('batching', () => {
  it('searches in the first call, then processes at most 25 items per call', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const hits = Array.from({ length: 60 }, (_, i) => hit(String(i + 1)));
    const f = fakeApi({ results: { [Q.name]: hits } });
    const first = await runSearch('c1', 'u1', { kvs, api: f.api });
    expect(first).toMatchObject({ done: false, phase: 'query' });
    expect(f.calls.getBody.length).toBe(0);
    const counts: number[] = [];
    let p: SearchProgress = first;
    while (!p.done) {
      const before = f.calls.getBody.length;
      p = await runSearch('c1', 'u1', { kvs, api: f.api }, p.cursor);
      counts.push(f.calls.getBody.length - before);
    }
    expect(BATCH_SIZE).toBe(25);
    expect(counts.filter((n) => n > 0)).toEqual([25, 25, 10]);
    expect(f.calls.search.length).toBe(7); // 6 queries (the 60-hit one is two pages), all before any item is read
    expect(p.processed).toBe(60);
    expect((await listItems(kvs, 'c1')).length).toBe(60);
    // Progress state is cleaned up.
    expect([...kvs.data.keys()].some((k) => k.startsWith('srch:'))).toBe(false);
  });

  it('finishes in one call when a one-query plan finds nothing', async () => {
    const kvs = memoryKvs();
    await newCase(kvs, { ...subject, accountId: undefined, emails: [] });
    const p = await runSearch('c1', 'u1', { kvs, api: fakeApi({}).api });
    expect(p.done).toBe(true);
  });

  it('a different account cannot continue someone else\'s run (their permissions apply)', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] } });
    const p = await runSearch('c1', 'u1', { kvs, api });
    if (p.done) throw new Error('expected a cursor');
    await expect(runSearch('c1', 'u2', { kvs, api }, p.cursor)).rejects.toThrow(/started by another/);
    await expect(runSearch('c1', 'u1', { kvs, api }, 'bogus')).rejects.toThrow(/not found/);
  });
});

describe('comments', () => {
  it('stores the parent id and location, and snapshots a footer comment eagerly at its pinned version', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const body = (v: number) => doc(t(`Jordan Rivers comment v${v}`));
    const { api } = fakeApi({
      results: { [Q.name]: [hit('77', 'ENG', { type: 'comment', location: 'footer', parentId: '10' })] },
      contents: { '77': { versions: [{ number: 1, when: '2026-11-01T00:00:00.000Z' }, { number: 2, when: '2026-12-09T00:00:00.000Z' }], body } },
    });
    await runAll('c1', 'u1', { kvs, api });
    const c = (await getItem(kvs, 'c1', '77'))!;
    expect(c.type).toBe('comment');
    expect(c.location).toBe('footer');
    expect(c.parentId).toBe('10');
    expect(c.pinnedVersion).toBe(1);
    expect(c.snapshotKeys!.length).toBeGreaterThan(0);
    const raw = (await Promise.all(c.snapshotKeys!.map((k) => kvs.get<string>(k)))).join('');
    expect(JSON.parse(raw)).toEqual(body(1));
  });

  it('an inline comment whose response shape is not as expected is stored for manual review with spans []', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({
      results: { [Q.name]: [hit('88', 'ENG', { type: 'comment', location: 'inline', parentId: '10', version: 3 })] },
      contents: { '88': { error: new ShapeError('inline comment: body.atlas_doc_format.value missing') } },
    });
    await runAll('c1', 'u1', { kvs, api });
    const c = (await getItem(kvs, 'c1', '88'))!;
    expect(c.location).toBe('inline');
    expect(c.needsManualReview).toBe(true);
    expect(c.spans).toEqual([]);
    expect(c.manualReviewReason).toMatch(/atlas_doc_format/);
  });
});

describe('size limit (never omit spans)', () => {
  it('a huge span list is stored in chunks under the KVS limit and round-trips intact; deleteCaseData removes it', async () => {
    const LIMIT = 240 * 1024;
    const base = memoryKvs();
    const kvs: KvsLike & { data: Map<string, unknown> } = {
      ...base,
      async set(k, v) {
        const bytes = new TextEncoder().encode(JSON.stringify(v)).length;
        if (bytes > LIMIT) throw new Error(`value too large for ${k}: ${bytes}`);
        return base.set(k, v);
      },
    };
    await newCase(kvs);
    const body = doc(t(Array.from({ length: 12000 }, (_, i) => `p${i}@example.com`).join(' ')));
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] }, contents: { '1': { body } } });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(i1.spans).toEqual([]);
    expect(i1.spanChunks).toBeGreaterThan(1);
    expect(i1.needsManualReview).toBeUndefined();
    expect('spansOmitted' in i1).toBe(false);
    const full = await loadSpans(kvs, i1);
    expect(full.length).toBe(12000);
    expect(full.every((sp) => sp.type === 'tp_email')).toBe(true);
    expect(ITEM_BUDGET_BYTES).toBeLessThan(LIMIT);
    await deleteCaseData(kvs, 'c1');
    expect([...kvs.data.keys()]).toEqual([]);
  });

  it('a fitting span list is stored inline, and loadSpans returns it', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const text = Array.from({ length: 1000 }, (_, i) => `p${i}@example.com`).join(' ');
    const { api } = fakeApi({ results: { [Q.name]: [hit('1')] }, contents: { '1': { body: doc(t(text)) } } });
    await runAll('c1', 'u1', { kvs, api });
    const i1 = (await getItem(kvs, 'c1', '1'))!;
    expect(i1.spans.length).toBe(1000);
    expect(i1.spanChunks).toBeUndefined();
    expect(await loadSpans(kvs, i1)).toEqual(i1.spans);
  });
});

describe('known people persistence and alias-only runs', () => {
  it('stores the final known-people set when a run finishes, and deleteCaseData removes it', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api } = fakeApi({
      results: { [Q.name]: [hit('1', 'ENG', { people: [{ accountId: 'a1', displayName: 'Sam Patel' }] })] },
      contents: { '1': { body: doc(t('Jordan Rivers met '), m('a2', '@Priya Shah')) } },
    });
    await runAll('c1', 'u1', { kvs, api });
    expect(await kvs.get('people:c1:all')).toEqual(['Sam Patel', 'Priya Shah']);
    await deleteCaseData(kvs, 'c1');
    expect(await kvs.get('people:c1:all')).toBeUndefined();
  });

  it('onlyAliases plans just the text query for those aliases and skips the first-name pass', async () => {
    const kvs = memoryKvs();
    await newCase(kvs);
    const { api, calls } = fakeApi({});
    let p = await runSearch('c1', 'u1', { kvs, api }, undefined, { onlyAliases: ['JR'] });
    while (!p.done) p = await runSearch('c1', 'u1', { kvs, api }, p.cursor);
    expect(calls.search).toHaveLength(1);
    expect(calls.search[0]).toContain('JR');
    expect(calls.search[0]).not.toContain('Jordan');
  });
});

