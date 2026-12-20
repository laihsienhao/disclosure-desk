import { isSubjectMention } from '../engine/detect';
import type { ConfluenceApi, ContentRef, HitPerson, SearchHit } from '../confluenceApi';
import { ATTACHMENTS_NOTE, planQueries } from '../engine/cql';
import { flattenAdf } from '../engine/adf';
import { detectSpans, specialCategoryHints } from '../engine/detect';
import type { AdfNode, PlannedQuery, Span, SubjectProfile } from '../engine/types';
import type { KvsLike } from '../store/kvs';
import type { Case, Item, MatchReason, SearchRun } from '../store/types';
import { getActiveCase, updateCase } from '../store/cases';
import { getItem, saveItem, upsertItem } from '../store/items';
import { addSearchRun, listSearchRuns } from '../store/searchRuns';
import { getSettings } from '../store/settings';
import { newId, safeId } from '../store/keys';
import { saveSnapshot } from '../store/snapshots';
import { markPackStale } from '../store/stale';
import { loadExtraPeople, saveKnownPeople } from '../store/people';
import { clearSpanChunks, writeSpanChunks } from '../store/spans';

export const BATCH_SIZE = 25;
export const FIRST_NAME_CAP = 200;
/** Safety cap for every other query, so a runaway result set cannot exhaust a run. Recorded as `capped`. */
export const QUERY_CAP = 2000;
/** Stop following `next` after this many pages of one query (empty pages with a cursor do happen). Recorded as `capped`. */
export const MAX_PAGES = 200;
/** At most this many search result pages per resolver call (one query per call at most), so a call stays within the time limit. */
export const PAGES_PER_CALL = 5;
/** Spans that would push an item record over this many UTF-8 bytes go to chunked keys (KVS values are capped at ~240 KiB). */
export const ITEM_BUDGET_BYTES = 200 * 1024;
const HITS_PER_CHUNK = 100;
const MAX_KNOWN_PEOPLE = 4000;
const RESTRICTED_NOTE = "Pages restricted inside a visible space cannot be found by any user-level search. Ask a Confluence admin to confirm that none of them hold relevant data.";

export interface SearchDeps { kvs: KvsLike; api: ConfluenceApi; now?: () => string }
/**
 * Progress for the UI loop. While `done` is false, call again with `cursor`.
 * Query phase: processed/total count queries; items phase: they count items.
 */
export type SearchProgress =
  | { done: false; phase: 'query' | 'items'; cursor: string; processed: number; total: number }
  | { done: true; run: SearchRun; processed: number; total: number };

/** A hit waiting to be pinned. `mention` = matched by the CQL mention query (to verify against the ADF). */
interface PendingHit { contentId: string; type: Item['type']; spaceKey: string; title: string; location?: 'footer' | 'inline'; parentId?: string; version?: number; createdAt?: string; reasons: MatchReason[]; mention: boolean }
interface RunState {
  caseId: string; runId: string; byAccountId: string; at: string;
  phase: 'query' | 'items';
  /** Planned queries; the first-name query is appended once the first pass is complete. */
  plan: PlannedQuery[]; firstNamePlanned: boolean;
  /** Current query: index, search cursor, hits and pages so far. */
  qi: number; qCursor?: string; qHits: number; qPages: number;
  queries: SearchRun['queries']; notes: string[]; cappedTerms: string[];
  coverage?: SearchRun['coverage'];
  knownPeople: string[];
  /** Pending hits live in `chunks` chunk keys; `total` is their count. */
  chunks: number; total: number; processed: number; newItems: number;
}

const stateKey = (caseId: string, runId: string) => `srch:${safeId(caseId, 'case id')}:${safeId(runId, 'run id')}`;
const chunkKey = (caseId: string, runId: string, i: number) => `${stateKey(caseId, runId)}:c${i}`;
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/**
 * Display names of people around the found content (creators, editors, mentioned people), for
 * third-party name detection. The subject is never included: not by accountId, not by any of
 * their names, aliases or first name. De-duplicated case-insensitively; a leading '@' is dropped.
 */
export function buildKnownPeople(people: HitPerson[], subject: SubjectProfile): string[] {
  const subjAcc = subject.accountId?.trim() ?? '';
  const own = new Set([...subject.fullNames, ...subject.aliases, subject.firstName ?? ''].map((n) => n.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of people) {
    if (subjAcc && p.accountId?.trim() === subjAcc) continue;
    const name = p.displayName.trim().replace(/^@/, '').trim();
    const k = name.toLowerCase();
    if (!name || own.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

/**
 * Latest version on or before the received date (UTC day, inclusive); else the current version, flagged.
 * When the case was created on the received day (the sample always is), the cut-off is the case's
 * creation time instead of the end of that day: an edit made after the case was opened is a change since
 * the request, never the request-date version, and a page first made after it reads as created after.
 */
export function choosePin(versions: { number: number; when: string }[], receivedOn: string, caseCreatedAt?: string): { pinnedVersion: number; createdAfterRequest: boolean } | undefined {
  if (versions.length === 0) return undefined;
  const cutoff = caseCreatedAt && caseCreatedAt.slice(0, 10) === receivedOn ? Date.parse(caseCreatedAt) : NaN;
  const before = Number.isNaN(cutoff)
    ? versions.filter((v) => v.when.slice(0, 10) <= receivedOn)
    : versions.filter((v) => { const t = Date.parse(v.when); return Number.isNaN(t) ? v.when.slice(0, 10) <= receivedOn : t <= cutoff; });
  if (before.length) return { pinnedVersion: Math.max(...before.map((v) => v.number)), createdAfterRequest: false };
  return { pinnedVersion: Math.max(...versions.map((v) => v.number)), createdAfterRequest: true };
}

const refOf = (h: { contentId: string; type: Item['type']; location?: 'footer' | 'inline' }): ContentRef =>
  ({ contentId: h.contentId, type: h.type, ...(h.location ? { location: h.location } : {}) });

const reasonFor = (q: PlannedQuery): MatchReason | 'mention' =>
  q.kind === 'mention' ? 'mention' : q.kind === 'creator' ? 'author' : q.kind === 'contributor' ? 'contributor' : q.kind === 'firstName' ? `firstName:${q.term}` : `text:${q.term}`;

// ---------- pending hits (chunked) ----------

async function loadHits(kvs: KvsLike, state: RunState): Promise<PendingHit[]> {
  const out: PendingHit[] = [];
  for (let i = 0; i < state.chunks; i++) out.push(...((await kvs.get<PendingHit[]>(chunkKey(state.caseId, state.runId, i))) ?? []));
  return out;
}

async function saveHits(kvs: KvsLike, state: RunState, list: PendingHit[], dirty: Set<number>): Promise<void> {
  const chunks = Math.ceil(list.length / HITS_PER_CHUNK);
  for (const i of [...dirty].sort((a, b) => a - b)) {
    if (i < chunks) await kvs.set(chunkKey(state.caseId, state.runId, i), list.slice(i * HITS_PER_CHUNK, (i + 1) * HITS_PER_CHUNK));
  }
  state.chunks = chunks;
  state.total = list.length;
}

// ---------- query phase ----------

/** Runs (part of) one query: at most PAGES_PER_CALL pages. Saves hits, then state. */
async function queryStep(c: Case, state: RunState, deps: SearchDeps): Promise<SearchProgress> {
  const { kvs, api } = deps;
  const list = await loadHits(kvs, state);
  const index = new Map(list.map((h, i) => [h.contentId, i]));
  const dirty = new Set<number>();
  const people: HitPerson[] = [];
  const add = (h: SearchHit, reason: MatchReason | 'mention') => {
    let i = index.get(h.contentId);
    if (i === undefined) {
      i = list.length;
      list.push({ contentId: h.contentId, type: h.type, spaceKey: h.spaceKey, title: h.title, reasons: [], mention: false,
        ...(h.location ? { location: h.location } : {}), ...(h.parentId ? { parentId: h.parentId } : {}),
        ...(h.version !== undefined ? { version: h.version } : {}), ...(h.createdAt ? { createdAt: h.createdAt } : {}) });
      index.set(h.contentId, i);
    }
    const p = list[i]!;
    if (reason === 'mention') p.mention = true;
    else if (!p.reasons.includes(reason)) p.reasons.push(reason);
    dirty.add(Math.floor(i / HITS_PER_CHUNK));
    people.push(...(h.people ?? []));
  };

  const q = state.plan[state.qi];
  if (q) {
    const cap = q.kind === 'firstName' ? FIRST_NAME_CAP : QUERY_CAP;
    const reason = reasonFor(q);
    let finished = false;
    let capped = false;
    for (let n = 0; n < PAGES_PER_CALL && !finished; n++) {
      const page = await api.search(q.cql, state.qCursor);
      state.qPages++;
      state.qCursor = page.next;
      for (const r of page.results) {
        if (state.qHits >= cap) { capped = true; break; }
        add(r, reason);
        state.qHits++;
      }
      if (capped || !state.qCursor) finished = true;
      else if (state.qHits >= cap || state.qPages >= MAX_PAGES) { capped = true; finished = true; }
    }
    if (finished) {
      state.queries.push({ cql: q.cql, hits: state.qHits, ...(capped ? { capped } : {}) });
      if (capped && q.kind !== 'firstName') state.cappedTerms.push(q.kind === 'text' ? q.term : q.kind);
      if (capped && q.kind === 'firstName') state.notes.push(`First-name search capped at ${FIRST_NAME_CAP} results; refine with aliases or IDs if more are expected.`);
      state.qi++;
      delete state.qCursor;
      state.qHits = 0;
      state.qPages = 0;
    }
  }

  // End of the first pass: plan the first-name query, scoped to spaces of text hits (full name, alias, email, ID).
  if (state.qi >= state.plan.length && !state.firstNamePlanned) {
    state.firstNamePlanned = true;
    const firstName = c.subject.firstName?.trim() ?? '';
    const spaces = [...new Set(list.filter((h) => h.reasons.some((r) => r.startsWith('text:'))).map((h) => h.spaceKey).filter(Boolean))].sort();
    const fq = firstName && spaces.length ? planQueries(c.subject, { firstNameSpaces: spaces }).find((p) => p.kind === 'firstName') : undefined;
    if (fq) {
      state.plan.push(fq);
      state.notes.push(`First-name search limited to spaces where full-name, alias, email or ID searches found hits (${spaces.join(', ')}); its hits are ambiguous until a reviewer checks them.`);
    } else if (firstName) {
      state.notes.push('First-name search not run: no full-name, alias, email or ID hits to limit its scope to.');
    } else {
      state.notes.push('First-name search not run: no first name recorded for the subject.');
    }
  }

  // All queries done: coverage, then move to the items phase.
  if (state.qi >= state.plan.length && state.firstNamePlanned) {
    if (state.cappedTerms.length) state.notes.push(`Results capped at ${QUERY_CAP} per query for: ${state.cappedTerms.join(', ')}.`);
    state.notes.push(RESTRICTED_NOTE, ATTACHMENTS_NOTE);
    const [userSpaces, appSpaces] = await Promise.all([api.listSpacesAsUser(), api.listSpacesAsApp()]);
    const prior = (await listSearchRuns(kvs, c.id)).at(-1);
    const outOfScope = prior?.coverage.outOfScope ?? [];
    const user = new Set(userSpaces);
    const oos = new Set(outOfScope.map((o) => o.space));
    state.coverage = {
      searchedSpaces: [...user].sort(),
      gapSpaces: [...new Set(appSpaces)].filter((s) => !user.has(s) && !oos.has(s)).sort(),
      outOfScope,
    };
    state.phase = 'items';
  }

  state.knownPeople = buildKnownPeople([...state.knownPeople.map((displayName) => ({ displayName })), ...people], c.subject).slice(0, MAX_KNOWN_PEOPLE);
  await saveHits(kvs, state, list, dirty);
  await kvs.set(stateKey(c.id, state.runId), state);
  if (state.phase === 'items') {
    if (state.total === 0) return finish(state, deps);
    return { done: false, phase: 'items', cursor: state.runId, processed: 0, total: state.total };
  }
  return { done: false, phase: 'query', cursor: state.runId, processed: state.qi, total: state.plan.length + (state.firstNamePlanned ? 0 : 1) };
}

async function start(c: Case, byAccountId: string, deps: SearchDeps, onlyAliases?: string[]): Promise<SearchProgress> {
  const { kvs } = deps;
  const at = (deps.now ?? (() => new Date().toISOString()))();
  // A new run replaces any abandoned one for this case.
  for (const r of await kvs.listByPrefix<unknown>(`srch:${c.id}:`)) await kvs.delete(r.key);
  const state: RunState = {
    caseId: c.id, runId: newId(at), byAccountId, at, phase: 'query',
    // Alias-only run (an accepted alias proposal): just the text queries for those aliases; no first-name pass.
    plan: onlyAliases
      ? planQueries({ fullNames: [], aliases: onlyAliases, emails: [], ids: [] }).filter((p) => p.kind === 'text')
      : planQueries(c.subject).filter((p) => p.kind !== 'firstName'),
    firstNamePlanned: !!onlyAliases,
    qi: 0, qHits: 0, qPages: 0, queries: [], notes: [], cappedTerms: [],
    knownPeople: [], chunks: 0, total: 0, processed: 0, newItems: 0,
  };
  if (onlyAliases) state.notes.push(`Search limited to the new alias (${onlyAliases.join(', ')}).`);
  const progress = await queryStep(c, state, deps); // throws before anything is saved if the first query fails
  if (c.status === 'open' && !progress.done) await updateCase(kvs, c.id, { status: 'searching' });
  return progress;
}

// ---------- items phase ----------

interface Read { spans: Span[]; hints: string[]; mentioned: boolean; adf: AdfNode; mentionNames: HitPerson[] }

async function readAt(api: ConfluenceApi, ref: ContentRef, version: number, c: Case, knownPeople: string[], idPatterns: string[], extraPeople: string[]): Promise<Read> {
  const { adf } = await api.getBody(ref, version); // confluence.ts refuses a body whose version differs
  const flat = flattenAdf(adf);
  const subjAcc = c.subject.accountId?.trim() ?? '';
  const subjNames = [...c.subject.fullNames, ...c.subject.aliases].filter((n) => n.trim());
  const isSubj = (m: (typeof flat.mentions)[number]) => isSubjectMention(m, flat.text, c.subject, subjNames);
  const mentionNames = flat.mentions.filter((m) => m.accountId && !isSubj(m)).map((m) => ({ accountId: m.accountId, displayName: flat.text.slice(m.start, m.end) }));
  const people = buildKnownPeople([...knownPeople, ...extraPeople].map((displayName) => ({ displayName })).concat(mentionNames), c.subject);
  return {
    spans: detectSpans(flat, c.subject, { knownPeople: people, idPatterns }),
    hints: specialCategoryHints(flat.text),
    mentioned: flat.mentions.some((m) => !!m.accountId && isSubj(m)),
    adf,
    mentionNames,
  };
}

/** Spans go inline when the item fits the budget, else into chunk keys: spans are never omitted. */
async function storeSpans(kvs: KvsLike, item: Item, spans: Span[]): Promise<void> {
  if (utf8Bytes(JSON.stringify({ ...item, spans, spanChunks: undefined })) <= ITEM_BUDGET_BYTES) {
    if (item.spanChunks) await clearSpanChunks(kvs, item.caseId, item.contentId);
    item.spans = spans;
    delete item.spanChunks;
  } else {
    item.spans = [];
    item.spanChunks = await writeSpanChunks(kvs, item.caseId, item.contentId, spans);
  }
}

/**
 * Pins (if unpinned) and reads the item at its pinned version, filling spans, hints and the comment
 * snapshot. Failures set `pinError` / `readError` (and needsManualReview); success clears them.
 * Returns whether the pinned ADF mentions the subject, or undefined if it could not be read.
 */
async function pinAndRead(item: Item, c: Case, state: RunState, idPatterns: string[], extraPeople: string[], deps: SearchDeps): Promise<boolean | undefined> {
  const { kvs, api } = deps;
  const ref = refOf(item);
  delete item.pinError; delete item.readError; delete item.needsManualReview; delete item.manualReviewReason;
  if (item.pinnedVersion === 0) {
    try {
      const pin = choosePin(await api.versionsAt(ref), c.receivedOn, c.createdAt);
      if (pin) { item.pinnedVersion = pin.pinnedVersion; item.createdAfterRequest = pin.createdAfterRequest; }
      else item.pinError = 'version history unavailable: no versions listed';
    } catch (e) {
      item.pinError = `version history unavailable: ${errText(e)}`;
    }
  }
  let mentioned: boolean | undefined;
  if (!item.pinError) {
    try {
      const r = await readAt(api, ref, item.pinnedVersion, c, state.knownPeople, idPatterns, extraPeople);
      await storeSpans(kvs, item, r.spans);
      item.specialHints = r.hints;
      mentioned = r.mentioned;
      if (r.mentionNames.length) state.knownPeople = buildKnownPeople([...state.knownPeople.map((displayName) => ({ displayName })), ...r.mentionNames], c.subject).slice(0, MAX_KNOWN_PEOPLE);
      // Comments are hard-deleted (no trash), so they are snapshotted eagerly at their pinned version.
      if (item.type === 'comment' && !item.snapshotKeys?.length) item.snapshotKeys = await saveSnapshot(kvs, c.id, item.contentId, r.adf, item.pinnedVersion);
    } catch (e) {
      item.readError = `body at v${item.pinnedVersion} unavailable: ${errText(e)}`;
    }
  }
  const problem = item.pinError ?? item.readError;
  if (problem) { item.needsManualReview = true; item.manualReviewReason = problem; }
  return mentioned;
}

async function processHit(h: PendingHit, c: Case, state: RunState, idPatterns: string[], extraPeople: string[], deps: SearchDeps): Promise<boolean> {
  const { kvs, api } = deps;
  const subjAcc = c.subject.accountId?.trim() ?? '';
  const mentionReason = (ok: boolean): MatchReason => (ok ? 'mentioned' : `text:${subjAcc}`);

  const existing = await getItem(kvs, c.id, h.contentId);
  if (existing) {
    // Re-run: reasons merge; pin, decision, overrides and spans stay — unless the item was never
    // pinned or read, in which case pinning and reading are retried (and the flags cleared on success).
    const item: Item = { ...existing, reasons: [...new Set([...existing.reasons, ...h.reasons])] };
    const repair = existing.pinnedVersion === 0 || !!existing.pinError || !!existing.readError;
    let mentioned = repair ? await pinAndRead(item, c, state, idPatterns, extraPeople, deps) : undefined;
    if (h.mention && !item.reasons.includes('mentioned')) {
      if (mentioned === undefined && item.pinnedVersion > 0 && !item.readError) {
        try { mentioned = (await readAt(api, refOf(item), item.pinnedVersion, c, state.knownPeople, idPatterns, extraPeople)).mentioned; } catch { mentioned = false; }
      }
      const r = mentionReason(mentioned === true);
      if (!item.reasons.includes(r)) item.reasons.push(r);
    }
    if (repair) await saveItem(kvs, item);
    else await upsertItem(kvs, item);
    return false;
  }

  const item: Item = {
    caseId: c.id, contentId: h.contentId, type: h.type, spaceKey: h.spaceKey, title: h.title,
    pinnedVersion: 0, createdAfterRequest: false,
    reasons: [...h.reasons], spans: [], overrides: [], decision: 'unreviewed', ambiguousConfirmed: false, specialHints: [],
    ...(h.location ? { location: h.location } : {}), ...(h.parentId ? { parentId: h.parentId } : {}),
  };
  const mentioned = await pinAndRead(item, c, state, idPatterns, extraPeople, deps);
  if (h.mention) item.reasons.push(mentionReason(mentioned === true));
  return (await upsertItem(kvs, item)).created;
}

async function itemStep(c: Case, state: RunState, deps: SearchDeps): Promise<SearchProgress> {
  const { kvs } = deps;
  const { idPatterns } = await getSettings(kvs);
  // Names added to the case (Search tab, or the sample's fictional colleagues). Kept out of state.knownPeople, which is the harvested set.
  const extraPeople = await loadExtraPeople(kvs, c.id);
  const end = Math.min(state.processed + BATCH_SIZE, state.total);
  const chunkCache = new Map<number, PendingHit[]>();
  for (let i = state.processed; i < end; i++) {
    const ci = Math.floor(i / HITS_PER_CHUNK);
    if (!chunkCache.has(ci)) chunkCache.set(ci, (await kvs.get<PendingHit[]>(chunkKey(c.id, state.runId, ci))) ?? []);
    const h = chunkCache.get(ci)![i % HITS_PER_CHUNK];
    if (!h) throw new Error('Search progress is corrupt; start a new search.');
    if (await processHit(h, c, state, idPatterns, extraPeople, deps)) state.newItems++;
    state.processed = i + 1;
  }
  await kvs.set(stateKey(c.id, state.runId), state);
  if (state.processed >= state.total) return finish(state, deps);
  return { done: false, phase: 'items', cursor: state.runId, processed: state.processed, total: state.total };
}

async function finish(state: RunState, deps: SearchDeps): Promise<SearchProgress> {
  const { kvs } = deps;
  const run = await addSearchRun(kvs, {
    caseId: state.caseId, id: state.runId, at: state.at, byAccountId: state.byAccountId,
    queries: state.queries, newItems: state.newItems,
    coverage: state.coverage ?? { searchedSpaces: [], gapSpaces: [], outOfScope: [] }, note: state.notes.join(' '),
  });
  await saveKnownPeople(kvs, state.caseId, state.knownPeople); // review re-detects with the final set
  for (const r of await kvs.listByPrefix<unknown>(`${stateKey(state.caseId, state.runId)}:`)) await kvs.delete(r.key);
  await kvs.delete(stateKey(state.caseId, state.runId));
  const c = await getActiveCase(kvs, state.caseId);
  if (c) {
    if (c.status === 'open' || c.status === 'searching') await updateCase(kvs, c.id, { status: 'reviewing' });
    // New items after a pack build make it stale. Separate key, no case rewrite (store/stale.ts).
    else if (c.status === 'pack-built' && state.newItems > 0) await markPackStale(kvs, c.id, (deps.now ?? (() => new Date().toISOString()))());
  }
  return { done: true, run, processed: state.processed, total: state.total };
}

/**
 * Search, pin and log, resumable. Every call does a bounded amount of work and returns
 * `{done:false, cursor}` until the run is complete:
 *  - query phase: at most one query and PAGES_PER_CALL result pages per call (first pass, then the
 *    first-name pass, then coverage);
 *  - items phase: at most BATCH_SIZE items pinned and analysed per call.
 * The final call writes the SearchRun log entry and moves the case open/searching -> reviewing.
 * All content reads go through `deps.api` (asUser in production): the caller's permissions apply,
 * so only the account that started a run may continue it.
 */
export async function runSearch(caseId: string, byAccountId: string, deps: SearchDeps, cursor?: string, opts: { onlyAliases?: string[] } = {}): Promise<SearchProgress> {
  const c = await getActiveCase(deps.kvs, caseId);
  if (!c) throw new Error(`case not found: ${caseId}`);
  if (c.status === 'closed') throw new Error('This case is closed; searches are not allowed.');
  if (cursor === undefined) return start(c, byAccountId, deps, opts.onlyAliases?.length ? opts.onlyAliases : undefined);
  const state = await deps.kvs.get<RunState>(stateKey(c.id, cursor));
  if (!state) throw new Error('Search run not found or already finished; start a new search.');
  if (state.byAccountId !== byAccountId) throw new Error('This search was started by another team member; it runs with their permissions. Start a new search.');
  return state.phase === 'query' ? queryStep(c, state, deps) : itemStep(c, state, deps);
}
