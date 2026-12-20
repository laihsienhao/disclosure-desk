import { ConfluenceError, PurgeFailed, type ConfluenceWriteApi, type ContentRef, type PageInfo, type RestrictionSet } from '../confluenceApi';
import { buildPackAdf, type PackInput } from '../engine/pack';
import { detectSpans } from '../engine/detect';
import { redactionSet, renderRedacted } from '../engine/policy';
import type { AdfNode } from '../engine/types';
import type { KvsLike } from '../store/kvs';
import type { AuditEntry, Case, HoldEvent, Item } from '../store/types';
import { addAudit, listAudit } from '../store/audit';
import { getActiveCase, updateCase } from '../store/cases';
import { listItems } from '../store/items';
import { listHoldEvents } from '../store/holdEvents';
import { loadCasePeople } from '../store/people';
import { listSearchRuns } from '../store/searchRuns';
import { getSettings } from '../store/settings';
import { clearStaleMarks } from '../store/stale';
import { newId, safeId } from '../store/keys';
import { applyOverrides, hasAmbiguousSpan, loadItemText, unresolvedReason, viewBlocker } from './review';
import { checkDriftPage, DRIFT_PAGE_SIZE, isGoneEvent } from './hold';
import { buildKnownPeople } from './search';

/**
 * The disclosure pack: one restricted Confluence page per case, built asUser by the
 * person who clicks. Its first part is what the data subject receives, so the build FAILS CLOSED:
 * every blocker is collected and nothing is written to Confluence while any remains.
 *
 * Flow (resumable like search, `{done:false, cursor}`):
 *  1. drift phase: the hold safety net (checkDriftPage, reader 'user') over every item, within a time
 *     budget per call; progress lives in `packrun:<caseId>:cur`, so a client cursor cannot skip it;
 *  2. build phase (one call): gate and render every item through the review path (loadItemText,
 *     applyOverrides, redactionSet), redact titles, build the ADF (engine/pack.ts, pure);
 *  3. write: first build = create the page with a placeholder body (no case content), restrict it
 *     to the caller + case-team group, delete + purge it if that fails, then write the body. A rebuild
 *     re-applies the restrictions and then updates the SAME page (version + 1), so Confluence's page
 *     history keeps every earlier pack.
 */
export interface PackDeps { kvs: KvsLike; api: ConfluenceWriteApi; now?: () => string; /** ms clock for the time budget (tests). */ clock?: () => number }

export type PackProgress =
  | { done: false; phase: 'drift' | 'build'; cursor: string; checked: number; total: number }
  | { done: true; pageId: string; url: string; packBuiltAt: string; disclosed: number; withheld: number; unavailable: number };

/**
 * What the buildPack RESOLVER returns: the progress union plus the two refusals the Desk branches on.
 * The service throws PackBlocked / PackPageMissing; the resolver turns them into these results.
 */
export type PackResult =
  | PackProgress
  /** PackBlocked: every reason, for the Desk to list. */
  | { done: false; blocked: { blockers: string[] } }
  /** PackPageMissing: the Desk offers an explicit "create a new pack page" (with a spaceKey). */
  | { done: false; pageMissing: true };

export const PACK_PARENT_TITLE = 'Disclosure packs';
/** No subject name in the title: the parent page is not restricted, and the page is briefly unrestricted on creation. */
export const packTitle = (caseId: string) => `Disclosure pack: ${caseId}`;
/** The drift phase stops starting new pages after this, so the build phase gets a fresh call (resolver limit ~25 s). */
export const DRIFT_BUDGET_MS = 10_000;
const RUN_TTL_MS = 10 * 60_000;
const LOAD_CONCURRENCY = 5;

/** The build is refused; `blockers` lists every reason, for the Desk to show. */
export class PackBlocked extends Error {
  constructor(readonly blockers: string[]) {
    super(`The pack cannot be built yet:\n- ${blockers.join('\n- ')}`);
    this.name = 'PackBlocked';
  }
}

/** The stored pack page is gone (or not visible to the caller) and no spaceKey was given for a new one. */
export class PackPageMissing extends Error {
  constructor() { super('The pack page no longer exists (or you cannot see it). Choose a space to create a new pack page.'); this.name = 'PackPageMissing'; }
}

/** `notVisible`: content ids the drift check could not read as this user (reported, never persisted, since a 404 may just mean "restricted from you"); they block the build (withheld items too). */
interface PackRun { runId: string; by: string; cursor?: string; driftDone: boolean; startedAt: number; checked: number; notVisible: string[] }
const runKey = (caseId: string) => `packrun:${safeId(caseId, 'case id')}:cur`;

/** True while a pack build is under way for the case (its run record exists and has not expired). */
export async function packBuildInProgress(kvs: KvsLike, caseId: string, nowMs: number = Date.now()): Promise<boolean> {
  const run = await kvs.get<PackRun>(runKey(caseId));
  return !!run && nowMs - run.startedAt <= RUN_TTL_MS;
}

const nowOf = (d: PackDeps) => (d.now ?? (() => new Date().toISOString()))();
const clockOf = (d: PackDeps) => (d.clock ?? Date.now)();
const refOf = (i: Item): ContentRef => ({ contentId: i.contentId, type: i.type, ...(i.location ? { location: i.location } : {}) });
const titleOf = (i: Item) => i.title || `(untitled ${i.type} ${i.contentId})`;

const PLACEHOLDER: AdfNode = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'This disclosure pack is being prepared.' }] }] } as AdfNode;
const PARENT_BODY: AdfNode = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Disclosure packs prepared with Disclosure Desk. Each pack is restricted to its case team.' }] }] } as AdfNode;

/** Link to the item at its request-time version (pages and blog posts) or to the comment on its parent. Ids only, no titles. */
function sourceUrl(base: string, i: Item): string {
  if (i.type === 'comment' && i.parentId) return `${base}/pages/viewpage.action?pageId=${encodeURIComponent(i.parentId)}&focusedCommentId=${encodeURIComponent(i.contentId)}`;
  return `${base}/pages/viewpage.action?pageId=${encodeURIComponent(i.contentId)}${i.pinnedVersion > 0 ? `&pageVersion=${i.pinnedVersion}` : ''}`;
}

/**
 * Sets read + update restrictions, then reads them back (byOperation) and checks that BOTH
 * operations include the caller and the case-team group before any case content is written (a).
 * Any failure, including an unexpected read-back shape, throws.
 */
async function restrictAndVerify(api: ConfluenceWriteApi, id: string, want: RestrictionSet): Promise<void> {
  await api.setRestrictions(id, want);
  const got = await api.getRestrictions(id);
  const norm = (x: string) => x.trim().toLowerCase();
  for (const op of [got.read, got.update]) {
    const users = new Set(op.userIds);
    const groups = new Set(op.groupIds.map(norm));
    if (!want.userIds.every((u) => users.has(u)) || !want.groupIds.every((g) => groups.has(norm(g)))) throw new Error('restrictions did not take effect');
  }
}

const detail = (e: unknown) => (e instanceof ConfluenceError ? ` (HTTP ${e.status})` : '');

async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < xs.length; i += n) out.push(...(await Promise.all(xs.slice(i, i + n).map(f))));
  return out;
}

export async function buildPack(caseId: string, who: string, deps: PackDeps, opts: { cursor?: string; spaceKey?: string } = {}): Promise<PackProgress> {
  const { kvs } = deps;
  const c = await getActiveCase(kvs, caseId);
  if (!c) throw new Error('Case not found.');
  if (c.status === 'closed') throw new Error('This case is closed; the pack can no longer be rebuilt.');
  const start = clockOf(deps);

  // ---- 1. drift phase (resumable; progress is server-side) ----
  let run: PackRun;
  if (opts.cursor === undefined) {
    run = { runId: newId(nowOf(deps)), by: who, driftDone: false, startedAt: start, checked: 0, notVisible: [] };
    await kvs.set(runKey(caseId), run); // visible to closeCase even if this call finishes the build (deleted in finally)
  } else {
    const saved = await kvs.get<PackRun>(runKey(caseId));
    if (!saved || saved.runId !== opts.cursor || start - saved.startedAt > RUN_TTL_MS) throw new Error('This pack build has expired or was replaced; start again.');
    if (saved.by !== who) throw new Error('This pack build was started by someone else; start again.');
    run = { ...saved, notVisible: saved.notVisible ?? [] };
  }
  const total = (await listItems(kvs, caseId)).length;
  const driftedThisCall = !run.driftDone;
  while (!run.driftDone) {
    const page = await checkDriftPage(caseId, { kvs, api: deps.api, ...(deps.now ? { now: deps.now } : {}) }, { reader: 'user', ...(run.cursor !== undefined ? { cursor: run.cursor } : {}) });
    run.notVisible = [...new Set([...run.notVisible, ...page.notVisible])];
    if (page.next !== undefined) { run.cursor = page.next; run.checked = Math.min(total, run.checked + DRIFT_PAGE_SIZE); }
    else { run.driftDone = true; delete run.cursor; run.checked = total; }
    if (!run.driftDone && clockOf(deps) - start > DRIFT_BUDGET_MS) {
      await kvs.set(runKey(caseId), run);
      return { done: false, phase: 'drift', cursor: run.runId, checked: run.checked, total };
    }
  }
  if (driftedThisCall && clockOf(deps) - start > DRIFT_BUDGET_MS) { // leave the build a fresh call's full time limit
    await kvs.set(runKey(caseId), run);
    return { done: false, phase: 'build', cursor: run.runId, checked: total, total };
  }

  // ---- 2 + 3. gate, render, write ----
  try {
    return await build(c.id, who, deps, opts.spaceKey, new Set(run.notVisible));
  } finally {
    await kvs.delete(runKey(caseId));
  }
}

type Evaluated =
  | { kind: 'disclosed'; d: PackInput['disclosed'][number] }
  | { kind: 'unavailable'; item: Item; reason: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'notVisible'; title: string }
  | { kind: 'ambiguous'; title: string };

async function build(caseId: string, who: string, deps: PackDeps, spaceKey: string | undefined, driftNotVisible: Set<string>): Promise<PackProgress> {
  const { kvs, api } = deps;
  // Taken AFTER the drift check: any later change (hold event, decision) leaves a stale mark newer than this.
  const builtAt = nowOf(deps);
  const c = await getActiveCase(kvs, caseId);
  if (!c) throw new Error('Case not found.');
  if (c.status === 'closed') throw new Error('This case is closed; the pack can no longer be rebuilt.');
  const settings = await getSettings(kvs);
  const group = settings.caseTeamGroup?.trim();
  if (!group) throw new Error('No case-team group is set in Settings, so the pack page cannot be restricted.');

  const blockers: string[] = [];
  if (c.status === 'open' || c.status === 'searching') blockers.push('The search has not finished: run it to the end first.');
  if ((await kvs.listByPrefix<unknown>(`srch:${caseId}:`)).length) blockers.push('A search is still running or was stopped. Let it finish, or run the search again.');
  const people = await loadCasePeople(kvs, caseId); // harvested by the search, plus names added to the case
  if (people.incomplete) blockers.push(viewBlocker(true, [])!);

  const items = (await listItems(kvs, caseId)).sort((a, b) => titleOf(a).localeCompare(titleOf(b)) || a.contentId.localeCompare(b.contentId));
  const holds = await listHoldEvents(kvs, caseId);
  const undecided = items.filter((i) => i.decision !== 'disclose' && i.decision !== 'withhold');
  if (undecided.length) blockers.push(`Still need a decision: ${undecided.map(titleOf).join(', ')}`);

  // Titles go to the data subject too: redact them with the same detector and policy (no overrides: those address body offsets).
  const known = buildKnownPeople(people.names.map((displayName) => ({ displayName })), c.subject);
  const redactTitle = (t: string) => {
    const flat = { text: t, mentions: [] };
    return renderRedacted(flat, redactionSet(detectSpans(flat, c.subject, { knownPeople: known, idPatterns: settings.idPatterns }), c.policy, []));
  };
  // Staff free text that reaches the pack: titles, withhold reasons (`other:` / member-state text) and the requester-facing reason take the same path.
  const safe = (i: Item): Item => ({ ...i, title: redactTitle(titleOf(i)), ...(i.withholdReason ? { withholdReason: redactTitle(i.withholdReason) } : {}), ...(i.requesterReason ? { requesterReason: redactTitle(i.requesterReason) } : {}) });

  const evaluated = await mapLimit(items.filter((i) => i.decision === 'disclose'), LOAD_CONCURRENCY, (i) => evaluate(deps, c, i, holds));
  // Any item the builder cannot read blocks, withheld ones too (b): the drift check's notVisible, unless the item is known to be gone.
  // Disclosed items were checked authoritatively by evaluate(); for withheld ones the drift report is confirmed with the
  // access probe, because the drift also reports a 404 on just the pinned version (purged history) of a readable item.
  const goneIds = new Set(holds.filter(isGoneEvent).map((h) => h.contentId));
  const suspect = items.filter((i) => i.decision === 'withhold' && driftNotVisible.has(i.contentId) && !goneIds.has(i.contentId));
  const probed = await mapLimit(suspect, LOAD_CONCURRENCY, async (i) => {
    try { return (await api.canRead(refOf(i))) === 'ok' ? undefined : titleOf(i); } catch { return titleOf(i); }
  });
  const notVisible = [...new Set([
    ...probed.filter((t): t is string => t !== undefined),
    ...evaluated.flatMap((e) => (e.kind === 'notVisible' ? [e.title] : [])),
  ])];
  const ambiguous = evaluated.flatMap((e) => (e.kind === 'ambiguous' ? [e.title] : []));
  blockers.push(...evaluated.flatMap((e) => (e.kind === 'blocked' ? [e.reason] : [])));
  if (notVisible.length) blockers.push(`You cannot open: ${notVisible.join(', ')}`);
  if (ambiguous.length) blockers.push(`Still need checking in Check: ${ambiguous.join(', ')}`);
  if (blockers.length) throw new PackBlocked(blockers);

  // ---- target page (reads only) ----
  let existing: PageInfo | undefined;
  if (c.packPageId) {
    try { existing = await api.getPage(c.packPageId); } catch (e) {
      if (!(e instanceof ConfluenceError && e.status === 404)) throw e;
      if (!spaceKey) throw new PackPageMissing();
    }
  }
  let space: { id: string; base?: string } | undefined;
  if (!existing) {
    if (!spaceKey) throw new Error('Choose a space for the pack page.');
    space = await api.getSpace(spaceKey);
    if (!space) throw new Error(`Space ${spaceKey} was not found, or you cannot see it.`);
  }
  const base = (existing?.base ?? space?.base ?? '/wiki').replace(/\/$/, '');

  // ---- the pack ----
  const input: PackInput = {
    case: c,
    disclosed: evaluated.flatMap((e) => (e.kind === 'disclosed' ? [{ ...e.d, item: safe(e.d.item), sourceUrl: sourceUrl(base, e.d.item) }] : [])),
    unavailable: evaluated.flatMap((e) => (e.kind === 'unavailable' ? [{ item: safe(e.item), reason: e.reason, sourceUrl: sourceUrl(base, e.item) }] : [])),
    withheld: items.filter((i) => i.decision === 'withhold').map((i) => ({ item: safe(i), sourceUrl: sourceUrl(base, i) })),
    runs: (await listSearchRuns(kvs, caseId)).map((r) => ({ ...r, coverage: { ...r.coverage, outOfScope: r.coverage.outOfScope.map((o) => ({ ...o, reason: redactTitle(o.reason) })) } })),
    holds,
    decisions: await namedDecisions(api, latestDecisions(await listAudit(kvs, caseId))),
    ...(c.coverLetter ? { coverLetter: c.coverLetter } : {}),
    generatedAt: builtAt,
  };
  const adf = buildPackAdf(input);
  const restrictTo = { userIds: [who], groupIds: [group] };

  // ---- writes ----
  let page: PageInfo;
  if (existing) {
    try { await restrictAndVerify(api, existing.id, restrictTo); } catch (e) {
      throw new Error(`Pack not updated: restrictions failed${detail(e)}. The existing pack page was not changed.`);
    }
    page = existing;
  } else {
    const parentId = (await api.findPage(space!.id, PACK_PARENT_TITLE)) ?? (await api.createPage({ spaceId: space!.id, title: PACK_PARENT_TITLE, adf: PARENT_BODY })).id;
    // Created with a placeholder: during the unrestricted moment before the restriction PUT, the page holds no case content.
    const created = await api.createPage({ spaceId: space!.id, title: packTitle(c.id), parentId, adf: PLACEHOLDER });
    try { await restrictAndVerify(api, created.id, restrictTo); } catch (e) {
      let cleanup = 'the page was deleted.';
      try { await api.deletePage(created.id); } catch (d) {
        cleanup = d instanceof PurgeFailed
          ? `the empty placeholder page ${created.id} (no case content) was trashed but not purged; purge it from the space trash.`
          : `the empty placeholder page ${created.id} (no case content) could not be deleted; delete it by hand.`;
      }
      throw new Error(`Pack not created: restrictions failed${detail(e)}; ${cleanup}`);
    }
    await updateCase(kvs, c.id, { packPageId: created.id }); // a failure below retries on this same restricted page
    page = created;
  }
  const written = await api.updatePage({ id: page.id, title: page.title, version: page.version + 1, adf });

  await updateCase(kvs, c.id, { status: 'pack-built', packPageId: page.id, packBuiltAt: builtAt, packStale: false });
  await clearStaleMarks(kvs, c.id, builtAt);
  const counts = { disclosed: input.disclosed.length, withheld: input.withheld.length, unavailable: input.unavailable.length };
  await addAudit(kvs, { caseId: c.id, at: nowOf(deps), who, what: 'pack-built', before: { packPageId: c.packPageId ?? null }, after: { pageId: page.id, version: written.version, packBuiltAt: builtAt, ...counts } });
  const url = written.url ?? page.url ?? `${base}/pages/viewpage.action?pageId=${page.id}`;
  return { done: true, pageId: page.id, url, packBuiltAt: builtAt, ...counts };
}

/** The latest decision per item from the audit log (entries are in write order): who made it and when. */
function latestDecisions(entries: AuditEntry[]): { contentId: string; by: string; at: string }[] {
  const out = new Map<string, { contentId: string; by: string; at: string }>();
  for (const e of entries) if (e.what === 'decision' && e.itemId) out.set(e.itemId, { contentId: e.itemId, by: e.who, at: e.at });
  return [...out.values()];
}

export const UNNAMED_DECIDER = 'a case-team member';

/** Deciders by display name (looked up once each, as the builder). Plain text only: a mention would notify them. */
async function namedDecisions(api: ConfluenceWriteApi, ds: { contentId: string; by: string; at: string }[]): Promise<NonNullable<PackInput['decisions']>> {
  const ids = [...new Set(ds.map((d) => d.by))];
  const names = new Map(await mapLimit(ids, LOAD_CONCURRENCY, async (id) => {
    let name: string | undefined;
    try { name = await api.userName?.(id); } catch { name = undefined; }
    return [id, name?.trim() || UNNAMED_DECIDER] as const;
  }));
  return ds.map((d) => ({ contentId: d.contentId, byName: names.get(d.by) ?? UNNAMED_DECIDER, at: d.at }));
}

/**
 * One disclosed item, through the review path. Unavailable only when the
 * request-time version is known to be gone: a gone hold event with no held copy, or a 404 on the
 * pinned version while the item itself is readable (version purged from history). A 403/404 that
 * may just mean "you cannot see it" blocks as notVisible; a transient failure blocks too.
 */
async function evaluate(deps: PackDeps, c: Case, item: Item, holds: HoldEvent[]): Promise<Evaluated> {
  const title = titleOf(item);
  const un = unresolvedReason(item);
  if (un) return { kind: 'blocked', reason: `${title}: ${un}` };
  const l = await loadItemText({ kvs: deps.kvs, api: deps.api, ...(deps.now ? { now: deps.now } : {}) }, c, item);
  if (l.kind === 'notVisible') {
    if (holds.some((h) => h.contentId === item.contentId && isGoneEvent(h))) {
      return { kind: 'unavailable', item, reason: item.unavailable ?? 'deleted or trashed after the request, and no copy of the request-time version was kept' };
    }
    if (l.status === 404) {
      let access: 'ok' | 'notFound' | 'forbidden' | 'error';
      try { access = await deps.api.canRead(refOf(item)); } catch { access = 'error'; }
      if (access === 'ok') return { kind: 'unavailable', item, reason: `the request-time version (v${item.pinnedVersion}) is no longer in the ${item.type === 'comment' ? 'comment' : 'page'} history` };
      if (access === 'error') return { kind: 'blocked', reason: `Could not load ${title} (access check failed); try again.` };
    }
    return { kind: 'notVisible', title };
  }
  if (l.kind === 'none') return { kind: 'blocked', reason: `Could not load ${title}${l.error ? ` (${l.error})` : ''}; try again.` };
  if (!item.ambiguousConfirmed && (await hasAmbiguousSpan(deps.kvs, item, l.spans))) return { kind: 'ambiguous', title };
  const { apply, stale } = applyOverrides(l.spans, item.overrides, l.flat.text.length);
  const b = viewBlocker(false, stale);
  if (b) return { kind: 'blocked', reason: `${title}: ${b}` };
  const redactedText = renderRedacted(l.flat, redactionSet(l.spans, c.policy, apply));
  const pinnedWhen = l.when ? l.when.slice(0, 10) : `on or before ${c.receivedOn}`;
  return { kind: 'disclosed', d: { item, redactedText, sourceUrl: '', pinnedWhen } };
}
