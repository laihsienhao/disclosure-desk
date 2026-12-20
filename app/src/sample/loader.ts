import type { AdfNode } from '../engine/types';
import type { KvsLike } from '../store/kvs';
import { createCase, getCase } from '../store/cases';
import { getSettings } from '../store/settings';
import { COMMENTS, PAGES, SAMPLE_COLLEAGUES, SAMPLE_SUBJECT } from './fixtures';
import { addCasePeople } from '../services/review';

export const SAMPLE_PARENT_TITLE = 'Acme Robotics sample (Disclosure Desk)';
/** The title earlier versions used; an existing page with it is reused so sites are not given a second parent. */
export const LEGACY_SAMPLE_PARENT_TITLE = 'Acme Robotics \u2014 sample (Disclosure Desk)';
const stateKey = (spaceKey: string) => `sample:state:${spaceKey}`;
const LATEST_KEY = 'sample:latest';

/**
 * What the loader needs from Confluence. Production wiring (sample/api.ts) runs every call asApp:
 * the sample pages and comments belong to the app, not to the admin who clicked Load sample.
 */
export interface SampleApi {
  getSpace(spaceKey: string): Promise<{ id: string } | undefined>;
  /** Id of the current page with exactly this title in the space, if any. */
  findPage(spaceId: string, title: string): Promise<string | undefined>;
  createPage(p: { spaceId: string; title: string; parentId?: string; adf: AdfNode }): Promise<{ id: string }>;
  createFooterComment(c: { pageId: string; adf: AdfNode }): Promise<void>;
  /** Content ids returned by a CQL search (all pages of results). */
  searchIds(cql: string): Promise<string[]>;
}
export interface SampleDeps {
  api: SampleApi; kvs: KvsLike; now?: () => Date;
  /** Time budget for one call, ms (default 15 s; a Forge resolver is killed at 25 s). */
  budgetMs?: number;
  /** Monotonic clock in ms, injectable for tests. */
  clock?: () => number;
}
export const SAMPLE_BUDGET_MS = 15_000;
export type SampleProgress = { done: false; busy?: true; pagesDone: number; pagesTotal: number; commentsDone: number; commentsTotal: number };
export type SampleResult = SampleProgress | { done: true; parentPageId: string; caseId: string };

interface SampleState { spaceKey: string; parentPageId: string; caseId?: string; pageIds: Record<string, string>; commentsDone: string[] }

/** "02-one-to-one-notes.adf.json" -> "Acme: one to one notes" (unique per space, no personal data in titles). */
export function sampleTitle(file: string): string {
  return 'Acme: ' + file.replace(/^\d+-/, '').replace(/\.adf\.json$/, '').replace(/-/g, ' ');
}

const para = (text: string): AdfNode => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } as AdfNode);

/**
 * Loads the fictional Acme sample (parent page, 14 child pages, comments, and a case). Idempotent:
 * existing pages are found by title and reused, comments are added once per page, and the case is
 * reused while it exists. The sample's fictional colleagues are added to the case's known people. The sample case's subject has NO accountId: fixtures/acme/subject.json
 * holds a fictional one that no real site has, and CQL on a non-existent user is unreliable. The
 * subject's @mentions are classed by display name instead (engine/detect.ts).
 */
async function runLoad(spaceKey: string, who: { accountId: string }, deps: SampleDeps, renew: () => Promise<void>): Promise<SampleResult> {
  const { api, kvs } = deps;
  const clock = deps.clock ?? Date.now;
  const startedAt = clock();
  const budget = deps.budgetMs ?? SAMPLE_BUDGET_MS;
  let ops = 0;
  // Always make at least one write per call so every call moves forward, then stop once the budget is spent.
  const outOfTime = () => ops > 0 && clock() - startedAt >= budget;
  const progress = (): SampleProgress => ({ done: false, pagesDone: Object.keys(state.pageIds).length, pagesTotal: PAGES.length, commentsDone: state.commentsDone.length, commentsTotal: COMMENTS.length });
  const space = await api.getSpace(spaceKey);
  if (!space) throw new Error(`Space ${spaceKey} was not found or is not visible to the app.`);

  const prev = await kvs.get<SampleState>(stateKey(spaceKey));
  const state: SampleState = prev ?? { spaceKey, parentPageId: '', pageIds: {}, commentsDone: [] };
  const save = async () => { await renew(); await kvs.set(stateKey(spaceKey), state); };
  // One sample case across spaces: reuse the case of any space already loaded (the page set differs per space, the case does not).
  // A closed or deleting case is read-only, so a reload makes a fresh one.
  const usable = async (id: string | undefined) => {
    if (!id) return false;
    const c = await getCase(kvs, id);
    return !!c && c.status !== 'closed' && !c.deleting;
  };
  const latest = await kvs.get<{ caseId: string }>(LATEST_KEY);
  if (!(await usable(state.caseId)) && (await usable(latest?.caseId))) state.caseId = latest!.caseId;

  if (!state.parentPageId) {
    state.parentPageId = (await api.findPage(space.id, SAMPLE_PARENT_TITLE))
      ?? (await api.findPage(space.id, LEGACY_SAMPLE_PARENT_TITLE))
      ?? (await api.createPage({ spaceId: space.id, title: SAMPLE_PARENT_TITLE, adf: para('Fictional sample data for Disclosure Desk. Acme Robotics and every person here are invented.') })).id;
    ops++;
  }
  await save();

  for (const p of PAGES) {
    if (state.pageIds[p.file]) continue;
    if (outOfTime()) return progress();
    const title = sampleTitle(p.file);
    const id = (await api.findPage(space.id, title)) ?? (await api.createPage({ spaceId: space.id, title, parentId: state.parentPageId, adf: p.adf })).id;
    state.pageIds[p.file] = id;
    ops++;
    await save();
  }
  for (const [i, c] of COMMENTS.entries()) {
    const k = `${i}`;
    if (state.commentsDone.includes(k)) continue;
    if (outOfTime()) return progress();
    const pageId = state.pageIds[c.pageFile];
    if (!pageId) throw new Error(`Sample comment refers to an unknown page: ${c.pageFile}`);
    await api.createFooterComment({ pageId, adf: c.adf });
    state.commentsDone.push(k);
    ops++;
    await save();
  }

  // Re-check right before creating: another space's load may have made the sample case meanwhile.
  const latestNow = await kvs.get<{ caseId: string }>(LATEST_KEY);
  if (!(await usable(state.caseId)) && (await usable(latestNow?.caseId))) state.caseId = latestNow!.caseId;
  let caseId = state.caseId;
  if (!caseId || !(await usable(caseId))) {
    const settings = await getSettings(kvs);
    const now = (deps.now ?? (() => new Date()))();
    const { accountId: _fictional, ...subject } = SAMPLE_SUBJECT;
    caseId = (await createCase(kvs, {
      ownerAccountId: who.accountId,
      subject: { ...subject, matchMentionsByName: true, aliases: [...subject.aliases], emails: [...subject.emails], ids: [...subject.ids], fullNames: [...subject.fullNames] },
      regime: 'UK',
      // Received today (UTC), after the pages above were made: each page's request-date version is the
      // one the loader created, so nothing reads as created after the request, and an edit made later
      // shows as a change since the request. Sample cases made by earlier versions keep their date.
      receivedOn: now.toISOString().slice(0, 10),
      // Same clock as receivedOn: versions are pinned by this time (choosePin), not by the end of the day.
      createdAt: now.toISOString(),
      pauses: [],
      extended: false,
      policy: { discloseStaffNames: settings.discloseStaffNamesDefault },
    })).id;
    state.caseId = caseId;
    await save();
  }
  // Seed the fictional colleagues as known people (idempotent, so loading again backfills an existing sample case).
  // Without this, colleagues named only in plain text are never detected: the sample pages are authored by the app.
  await addCasePeople(caseId, [...SAMPLE_COLLEAGUES], who.accountId, { kvs, now: () => (deps.now ?? (() => new Date()))().toISOString() });
  await kvs.set(LATEST_KEY, { caseId, spaceKey });
  return { done: true, parentPageId: state.parentPageId, caseId };
}

/** How many of the sample's pages the search index returns (CQL). `ready` once all are indexed. */
export async function sampleStatus(caseId: string, deps: Pick<SampleDeps, 'api' | 'kvs'>): Promise<{ indexed: number; total: number; ready: boolean }> {
  const latest = await deps.kvs.get<{ spaceKey?: string }>(LATEST_KEY);
  const st = latest?.spaceKey ? await deps.kvs.get<SampleState>(stateKey(latest.spaceKey)) : undefined;
  if (!st || st.caseId !== caseId || !st.parentPageId) return { indexed: 0, total: 0, ready: false };
  const created = new Set(Object.values(st.pageIds));
  const hits = await deps.api.searchIds(`ancestor = ${Number(st.parentPageId)} AND type = page`);
  const indexed = new Set(hits.filter((id) => created.has(id))).size;
  return { indexed, total: created.size, ready: created.size > 0 && indexed === created.size };
}

const lockKey = (spaceKey: string) => `sample:lock:${spaceKey}`;
export const SAMPLE_LEASE_MS = 60_000;
interface Lease { owner: string; expires: number }

/**
 * Takes a per-space lease (owner token + expiry) so two concurrent loads (double click, second tab) cannot
 * both write. KVS has no compare-and-set, so this is best effort: write, then read back and check we won.
 * A call that finds a live lease held by someone else writes nothing and returns { done:false, busy:true }.
 * The lease is renewed on every step and released when the call ends; an expired lease is taken over.
 */
export async function loadSample(spaceKey: string, who: { accountId: string }, deps: SampleDeps): Promise<SampleResult> {
  const { kvs } = deps;
  const clock = deps.clock ?? Date.now;
  const key = lockKey(spaceKey);
  const token = `${clock()}-${Math.random().toString(36).slice(2)}`;
  const busy = async (): Promise<SampleProgress> => {
    const st = await kvs.get<SampleState>(stateKey(spaceKey));
    return { done: false, busy: true, pagesDone: Object.keys(st?.pageIds ?? {}).length, pagesTotal: PAGES.length, commentsDone: st?.commentsDone.length ?? 0, commentsTotal: COMMENTS.length };
  };
  const held = await kvs.get<Lease>(key);
  if (held && held.owner !== token && held.expires > clock()) return busy();
  await kvs.set(key, { owner: token, expires: clock() + SAMPLE_LEASE_MS } satisfies Lease);
  if ((await kvs.get<Lease>(key))?.owner !== token) return busy();
  const renew = () => kvs.set(key, { owner: token, expires: clock() + SAMPLE_LEASE_MS } satisfies Lease);
  try {
    return await runLoad(spaceKey, who, deps, renew);
  } finally {
    if ((await kvs.get<Lease>(key))?.owner === token) await kvs.delete(key);
  }
}
