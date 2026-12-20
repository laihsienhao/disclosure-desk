import { isSubjectMention } from '../engine/detect';
import type { ConfluenceApi, ContentRef } from '../confluenceApi';
import { ConfluenceError } from '../confluenceApi';
import { computeDeadline } from '../engine/deadline';
import { flattenAdf } from '../engine/adf';
import { detectSpans } from '../engine/detect';
import { redactionSet, type Override } from '../engine/policy';
import type { Deadline, FlatText, Pause, Regime, Span, SubjectProfile } from '../engine/types';
import type { KvsLike } from '../store/kvs';
import type { Case, Decision, Item, Proposal } from '../store/types';
import { addAudit } from '../store/audit';
import { getActiveCase, updateCase } from '../store/cases';
import { getItem, listItems, updateItemReview, type ReviewPatch } from '../store/items';
import { listHoldEvents } from '../store/holdEvents';
import { addExtraPeople, loadCasePeople, loadExtraPeople, MAX_EXTRA_PEOPLE } from '../store/people';
import { listProposals, setProposalStatus } from '../store/proposals';
import { getSettings } from '../store/settings';
import { loadSnapshot, loadSnapshotKeys } from '../store/snapshots';
import { loadSpans } from '../store/spans';
import { markPackStale } from '../store/stale';
import { buildKnownPeople } from './search';
import { isGoneEvent } from './hold';

export interface ReviewDeps { kvs: KvsLike; api: ConfluenceApi; now?: () => string }

export interface ItemView {
  item: Item;
  flat: FlatText;
  /** What is blacked out: the policy applied to `spans` and the item's overrides. */
  redact: Span[];
  deadline: Deadline;
  /** The spans detected NOW (with the final known-people set), which the reviewer sees and overrides address. Offsets index into flat.text. */
  spans: Span[];
  /** The case's known-people list was never saved (old case, or a search that never finished): third-party names may be missed. Disclose is refused and the pack build refuses while this is set. */
  peopleIncomplete?: boolean;
  /** Stored overrides that no current span matches exactly. A stale `redact` is still applied (stored range, clamped to the text); a stale `reveal` is not. Disclose is refused, and the pack build refuses, while any exist. */
  staleOverrides: Override[];
  /** Set while the item has needsManualReview, pinError or readError: it cannot be disclosed and the pack build refuses while it is set. */
  unresolved?: string;
  /** 'none' = no text could be loaded (unpinned item, or a read error in `textError`). */
  textSource: 'snapshot' | 'pinned' | 'none';
  textError?: string;
}
export type NotVisible = { notVisible: true; item: Item };

const now = (d: Pick<ReviewDeps, 'now'>) => (d.now ?? (() => new Date().toISOString()))();
const refOf = (i: Item): ContentRef => ({ contentId: i.contentId, type: i.type, ...(i.location ? { location: i.location } : {}) });

// ---------- exemption reasons ----------
const COMMON = ['not about subject', 'legal privilege', 'management forecast', 'negotiations', 'confidential reference'];
/** The UK list follows DPA 2018 Schedule 2; the EU list is the generic one plus a member-state exemption (specify). Free text is `other:<text>`. */
export function withholdReasons(regime: Regime): string[] {
  return regime === 'EU' ? [...COMMON, 'member-state exemption'] : [...COMMON];
}
function validateReason(regime: Regime, reason: string | undefined): string {
  const r = (reason ?? '').trim();
  const bad = () => new Error(`Choose a reason to withhold this: ${withholdReasons(regime).join(', ')}, or Other with a short description.`);
  if (!r) throw bad();
  const m = /^(other|member-state exemption):(.*)$/s.exec(r);
  if (m) {
    if (!m[2]!.trim() || (m[1] === 'member-state exemption' && regime !== 'EU')) throw bad();
    return `${m[1]}:${m[2]!.trim()}`;
  }
  if (r === 'member-state exemption' || !withholdReasons(regime).includes(r)) throw bad();
  return r;
}

/** Why an item cannot be disclosed yet (undefined = resolved). The pack build refuses while any item returns a value. */
export function unresolvedReason(i: Item): string | undefined {
  const parts: string[] = [];
  if (i.needsManualReview) parts.push(i.manualReviewReason || 'needs manual review');
  if (i.pinError) parts.push(`request-time version not found: ${i.pinError}`);
  if (i.readError) parts.push(`could not read the text: ${i.readError}`);
  return parts.length ? parts.join('; ') : undefined;
}
export async function listUnresolvedItems(kvs: KvsLike, caseId: string): Promise<Item[]> {
  return (await listItems(kvs, caseId)).filter((i) => unresolvedReason(i) !== undefined);
}

// ---------- text and spans ----------
export type Loaded =
  /** `when` = the pinned version's creation time, when it was read from Confluence (not from a snapshot). */
  | { kind: 'ok'; flat: FlatText; spans: Span[]; source: 'snapshot' | 'pinned'; peopleIncomplete: boolean; when?: string }
  | { kind: 'none'; error?: string }
  /** `status` = the HTTP status of the pinned-version read (403/404), absent when the access probe decided. */
  | { kind: 'notVisible'; status?: number };

/**
 * The item's text at its PINNED version (never the current one): the hold snapshot when complete
 * (item.snapshotKeys, else the marker fallback), otherwise getBody at the pin. A 403/404 for the
 * reader means "not visible to you": nothing is persisted. Spans are re-detected with the
 * case's FINAL known-people set.
 */
export async function loadItemText(deps: ReviewDeps, c: Case, item: Item): Promise<Loaded> {
  const { kvs, api } = deps;
  let adf = undefined as Awaited<ReturnType<typeof loadSnapshot>>;
  let source: 'snapshot' | 'pinned' = 'snapshot';
  if (item.snapshotKeys?.length) adf = await loadSnapshot(kvs, item.snapshotKeys);
  if (!adf) {
    const keys = await loadSnapshotKeys(kvs, c.id, item.contentId, item.pinnedVersion > 0 ? item.pinnedVersion : undefined);
    if (keys) adf = await loadSnapshot(kvs, keys);
  }
  if (adf) {
    // A snapshot is served only if the reader could still reach the item, or the item is gone (trigger-recorded).
    let access: 'ok' | 'notFound' | 'forbidden';
    try { access = await api.canRead(refOf(item)); } catch (e) {
      return { kind: 'none', error: `access check failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (access === 'forbidden') return { kind: 'notVisible' };
    if (access === 'notFound' && !(await listHoldEvents(kvs, c.id)).some((h) => h.contentId === item.contentId && isGoneEvent(h))) return { kind: 'notVisible' };
  }
  let when: string | undefined;
  if (!adf) {
    source = 'pinned';
    if (!(item.pinnedVersion > 0)) return { kind: 'none' };
    try {
      const r = await api.getBody(refOf(item), item.pinnedVersion);
      if (r.version !== item.pinnedVersion) return { kind: 'none', error: `Confluence returned version ${r.version}, not the pinned ${item.pinnedVersion}` };
      adf = r.adf;
      when = r.when;
    } catch (e) {
      if (e instanceof ConfluenceError && (e.status === 403 || e.status === 404)) return { kind: 'notVisible', status: e.status };
      return { kind: 'none', error: e instanceof Error ? e.message : String(e) };
    }
  }
  const flat = flattenAdf(adf);
  const subjNames = [...c.subject.fullNames, ...c.subject.aliases].filter((n) => n.trim());
  const mentionNames = flat.mentions.filter((m) => m.accountId && !isSubjectMention(m, flat.text, c.subject, subjNames)).map((m) => ({ accountId: m.accountId, displayName: flat.text.slice(m.start, m.end) }));
  const people = await loadCasePeople(kvs, c.id); // harvested by the search, plus names added to the case
  const knownPeople = buildKnownPeople([...people.names.map((displayName) => ({ displayName })), ...mentionNames], c.subject);
  const { idPatterns } = await getSettings(kvs);
  return { kind: 'ok', flat, spans: detectSpans(flat, c.subject, { knownPeople, idPatterns }), source, peopleIncomplete: people.incomplete, ...(when ? { when } : {}) };
}

/**
 * Splits stored overrides into the ones to apply and the stale ones (no current span matches exactly).
 * A stale `redact` is still applied by its stored range, clamped to the text, so it can never expose text;
 * a stale `reveal` is not applied. Both are reported as `stale` so a person re-decides (disclose is refused meanwhile).
 */
export function applyOverrides(spans: Span[], overrides: Override[], textLength: number): { apply: Override[]; stale: Override[] } {
  const apply: Override[] = [];
  const stale: Override[] = [];
  for (const o of overrides) {
    if (spans.some((s) => s.start === o.start && s.end === o.end)) { apply.push(o); continue; }
    stale.push(o);
    if (o.action === 'redact') {
      const start = Math.max(0, Math.min(o.start, textLength));
      const end = Math.max(start, Math.min(o.end, textLength));
      if (end > start) apply.push({ start, end, action: 'redact' });
    }
  }
  return { apply, stale };
}

/** Why Disclose (and the pack build) is blocked by the case-level or override state of a loaded view (undefined = fine). */
export function viewBlocker(peopleIncomplete: boolean, stale: Override[]): string | undefined {
  if (peopleIncomplete) return 'The list of other people in this case is incomplete, so their names may be missed. Run the search again to complete it.';
  if (stale.length) return `${stale.length} manual ${stale.length === 1 ? 'redaction no longer matches' : 'redactions no longer match'} the text. Clear ${stale.length === 1 ? 'it' : 'them'} first.`;
  return undefined;
}

export async function getItemView(caseId: string, contentId: string, deps: ReviewDeps): Promise<ItemView | NotVisible> {
  const c = await requireCase(deps.kvs, caseId);
  const item = await requireItem(deps.kvs, caseId, contentId);
  const unresolved = unresolvedReason(item);
  const deadline = computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended });
  const l = await loadItemText(deps, c, item);
  if (l.kind === 'notVisible') return { notVisible: true, item };
  const base = { item, deadline, ...(unresolved ? { unresolved } : {}) };
  if (l.kind === 'none') return { ...base, flat: { text: '', mentions: [] }, redact: [], spans: [], staleOverrides: [], textSource: 'none', ...(l.error ? { textError: l.error } : {}) };
  const { apply, stale } = applyOverrides(l.spans, item.overrides, l.flat.text.length);
  return { ...base, flat: l.flat, spans: l.spans, redact: redactionSet(l.spans, c.policy, apply), staleOverrides: stale, textSource: l.source, ...(l.peopleIncomplete ? { peopleIncomplete: true } : {}) };
}

/**
 * Whether the reader may see evidence taken from this item (Rovo proposal quotes and reasons), by the
 * same rules as the item view: readable now (`canRead` 'ok'), or gone (404) with a
 * trigger-recorded gone event AND a stored snapshot. 403, a 404 without both, or a failed probe: no.
 */
export async function canSeeItem(deps: ReviewDeps, caseId: string, item: Item): Promise<boolean> {
  let access: 'ok' | 'notFound' | 'forbidden';
  try { access = await deps.api.canRead(refOf(item)); } catch { return false; }
  if (access === 'ok') return true;
  if (access !== 'notFound') return false;
  const snap = item.snapshotKeys?.length || (await loadSnapshotKeys(deps.kvs, caseId, item.contentId, item.pinnedVersion > 0 ? item.pinnedVersion : undefined));
  if (!snap) return false;
  return (await listHoldEvents(deps.kvs, caseId)).some((h) => h.contentId === item.contentId && isGoneEvent(h));
}

// ---------- helpers ----------
/** Whether the item has a subject_ambiguous span, stored (through loadSpans, so chunked spans count) or detected now. Disclose and the pack need `ambiguousConfirmed` then. */
export async function hasAmbiguousSpan(kvs: KvsLike, item: Item, current: Span[]): Promise<boolean> {
  return current.some((s) => s.type === 'subject_ambiguous') || (await loadSpans(kvs, item)).some((s) => s.type === 'subject_ambiguous');
}

async function requireCase(kvs: KvsLike, caseId: string): Promise<Case> {
  const c = await getActiveCase(kvs, caseId);
  if (!c) throw new Error('Case not found.');
  return c;
}
async function requireOpenCase(kvs: KvsLike, caseId: string): Promise<Case> {
  const c = await requireCase(kvs, caseId);
  if (c.status === 'closed') throw new Error('This case is closed; decisions can no longer be changed.');
  return c;
}
async function requireItem(kvs: KvsLike, caseId: string, contentId: string): Promise<Item> {
  const i = await getItem(kvs, caseId, contentId);
  if (!i) throw new Error('Item not found in this case.');
  return i;
}
const audit = (d: Pick<ReviewDeps, 'kvs' | 'now'>, caseId: string, who: string, what: string, itemId: string | undefined, before: unknown, after: unknown) =>
  addAudit(d.kvs, { caseId, at: now(d), who, what, ...(itemId ? { itemId } : {}), before, after });

/** A change to what the pack would contain: a pack-built case goes back to reviewing and its pack is marked stale (separate stale key, no case rewrite beyond the status). */
async function packChanged(d: Pick<ReviewDeps, 'kvs' | 'now'>, caseId: string): Promise<void> {
  const c = await getActiveCase(d.kvs, caseId);
  if (c?.status !== 'pack-built') return;
  await markPackStale(d.kvs, caseId, now(d));
  await updateCase(d.kvs, caseId, { status: 'reviewing' });
}

const decisionState = (i: Item) => ({ decision: i.decision, ...(i.withholdReason ? { withholdReason: i.withholdReason } : {}), ...(i.requesterReason ? { requesterReason: i.requesterReason } : {}) });

/** The requester-facing reason for an `other:` withhold: trimmed, at most 300 characters; dropped for any other reason. */
function cleanRequesterReason(reason: string | undefined, requesterReason: string | undefined): string | null {
  if (!reason?.startsWith('other:')) return null;
  const r = (requesterReason ?? '').replace(/\s+/g, ' ').trim();
  if (r.length > 300) throw new Error('Keep the reason for the requester under 300 characters.');
  return r || null;
}

/** Writes decision fields only (updateItemReview), so concurrent hold writes survive; audits before/after. */
async function writeDecision(d: ReviewDeps, c: Case, contentId: string, decision: Decision, reason: string | undefined, who: string, extra: ReviewPatch = {}, what = 'decision', gate?: (cur: Item) => void): Promise<Item> {
  const { before, after } = await updateItemReview(d.kvs, c.id, contentId, (cur) => {
    gate?.(cur); // checked against the freshly read item; a throw writes nothing
    return { decision, withholdReason: decision === 'withhold' ? reason : null, requesterReason: null, ...extra };
  });
  await audit(d, c.id, who, what, contentId, decisionState(before), decisionState(after));
  await packChanged(d, c.id);
  return after;
}

export async function decide(caseId: string, contentId: string, decision: Decision, reason: string | undefined, who: string, deps: ReviewDeps, requesterReason?: string): Promise<Item> {
  const c = await requireOpenCase(deps.kvs, caseId);
  const item = await requireItem(deps.kvs, caseId, contentId);
  if (decision === 'withhold') {
    const valid = validateReason(c.regime, reason);
    return writeDecision(deps, c, contentId, 'withhold', valid, who, { requesterReason: cleanRequesterReason(valid, requesterReason) });
  }
  if (decision === 'disclose') {
    const un = unresolvedReason(item);
    if (un) throw new Error(`This result cannot be disclosed yet: ${un}. Withhold it, or run the search again.`);
    const l = await loadItemText(deps, c, item);
    if (l.kind === 'notVisible') throw new Error("You cannot disclose a page you cannot open.");
    if (l.kind === 'none') throw new Error(`The text could not be loaded${l.error ? ` (${l.error})` : ''}, so it cannot be disclosed.`);
    // Stored spans only through loadSpans, so chunked items are read in full. Both the stored and the freshly detected spans gate the decision.
    const ambiguous = await hasAmbiguousSpan(deps.kvs, item, l.spans);
    const blocker = viewBlocker(l.peopleIncomplete, applyOverrides(l.spans, item.overrides, l.flat.text.length).stale);
    if (blocker) throw new Error(blocker);
    return writeDecision(deps, c, contentId, 'disclose', undefined, who, {}, 'decision', (cur) => {
      const un2 = unresolvedReason(cur);
      if (un2) throw new Error(`This result cannot be disclosed yet: ${un2}. Withhold it, or run the search again.`);
      if (ambiguous && !cur.ambiguousConfirmed) throw new Error('Check this result first: say whether it is about the requester.');
      const blocker2 = viewBlocker(l.peopleIncomplete, applyOverrides(l.spans, cur.overrides, l.flat.text.length).stale);
      if (blocker2) throw new Error(blocker2);
    });
  }
  return writeDecision(deps, c, contentId, decision, undefined, who);
}

export async function confirmSubject(caseId: string, contentId: string, who: string, deps: ReviewDeps): Promise<Item> {
  const c = await requireOpenCase(deps.kvs, caseId);
  await requireItem(deps.kvs, caseId, contentId);
  const { before, after } = await updateItemReview(deps.kvs, c.id, contentId, () => ({ ambiguousConfirmed: true }));
  await audit(deps, c.id, who, 'confirm-subject', contentId, { ambiguousConfirmed: before.ambiguousConfirmed }, { ambiguousConfirmed: true });
  return after;
}

/** Whole-span override: `[start,end)` must equal a current span exactly. `clear` removes the override on that span. */
export async function setOverride(caseId: string, contentId: string, o: { start: number; end: number; action: 'redact' | 'reveal' | 'clear' }, reason: string | undefined, who: string, deps: ReviewDeps): Promise<Item> {
  const c = await requireOpenCase(deps.kvs, caseId);
  const item = await requireItem(deps.kvs, caseId, contentId);
  if (!['redact', 'reveal', 'clear'].includes(o.action) || !Number.isInteger(o.start) || !Number.isInteger(o.end)) throw new Error('Invalid override.');
  const l = await loadItemText(deps, c, item);
  if (l.kind === 'notVisible') throw new Error("You cannot change what is hidden on a page you cannot open.");
  if (l.kind === 'none') throw new Error('The text could not be loaded, so nothing can be hidden or shown.');
  const isStored = o.action === 'clear' && item.overrides.some((x) => x.start === o.start && x.end === o.end); // a stale override can be cleared
  if (!isStored && !l.spans.some((s) => s.start === o.start && s.end === o.end)) throw new Error('Pick one whole highlighted name or detail.');
  const { before, after } = await updateItemReview(deps.kvs, c.id, contentId, (cur) => {
    const rest = cur.overrides.filter((x) => !(x.start === o.start && x.end === o.end));
    return { overrides: o.action === 'clear' ? rest : [...rest, { start: o.start, end: o.end, action: o.action }].sort((a, b) => a.start - b.start || a.end - b.end) };
  });
  const r = reason?.trim();
  await audit(deps, c.id, who, 'override', contentId, { overrides: before.overrides }, { overrides: after.overrides, ...(r ? { reason: r } : {}) });
  await packChanged(deps, c.id);
  return after;
}

export async function setPolicy(caseId: string, policy: { discloseStaffNames: boolean }, who: string, deps: ReviewDeps): Promise<Case> {
  const c = await requireOpenCase(deps.kvs, caseId);
  if (typeof policy?.discloseStaffNames !== 'boolean') throw new Error('Invalid policy.');
  const next = await updateCase(deps.kvs, caseId, { policy: { ...c.policy, discloseStaffNames: policy.discloseStaffNames } });
  await audit(deps, caseId, who, 'policy', undefined, c.policy, next.policy);
  await packChanged(deps, caseId);
  return (await getActiveCase(deps.kvs, caseId)) ?? next;
}

/** Replaces the subject's identifiers (Desk identifiers editor). Detection changes, so a built pack goes stale. Re-run the search to find new matches. */
export async function setSubject(caseId: string, subject: SubjectProfile, who: string, deps: ReviewDeps): Promise<Case> {
  const c = await requireOpenCase(deps.kvs, caseId);
  // The Desk editor does not carry matchMentionsByName (the sample case's flag). Keep it unless a real accountId now identifies the subject.
  const keep = !subject.accountId && c.subject.matchMentionsByName ? { matchMentionsByName: true } : {};
  const next = await updateCase(deps.kvs, caseId, { subject: { ...subject, ...keep } }); // validates firstName
  await audit(deps, caseId, who, 'subject', undefined, c.subject, next.subject);
  await packChanged(deps, caseId);
  return (await getActiveCase(deps.kvs, caseId)) ?? next;
}

const NAME_MAX = 120;
/**
 * Adds third-party names to the case (people the search cannot learn from authors or @mentions, for
 * example colleagues named only in plain text). They are redacted like harvested names. Add-only:
 * a name cannot be removed, and adding one only ever redacts more (first-name matching in engine/detect.ts is fail safe). Audited; a built
 * pack is marked out of date. The subject's own names are refused.
 */
export async function addCasePeople(caseId: string, names: unknown, who: string, deps: Pick<ReviewDeps, 'kvs' | 'now'>): Promise<{ added: string[]; people: string[] }> {
  const c = await requireOpenCase(deps.kvs, caseId);
  if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) throw new Error('Invalid names: expected a list of text values.');
  const clean = (names as string[]).map((n) => n.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!clean.length) throw new Error('Enter at least one name.');
  if (clean.length > MAX_EXTRA_PEOPLE) throw new Error(`Add at most ${MAX_EXTRA_PEOPLE} names at a time.`);
  const own = new Set([...c.subject.fullNames, ...c.subject.aliases, c.subject.firstName ?? ''].map((n) => n.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean));
  // Any name made only of the subject's name tokens ("Rivers", "Rivers Jordan") would redact the subject's own references.
  const ownTokens = new Set([...own].flatMap((n) => n.split(' ')));
  for (const n of clean) {
    if (n.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(n)) throw new Error(`Invalid name (at most ${NAME_MAX} characters, no control characters): ${n.slice(0, 40)}`);
    if (own.has(n.toLowerCase()) || n.toLowerCase().split(' ').every((t) => ownTokens.has(t))) throw new Error(`"${n}" is one of the requester's own names, or part of one, so it cannot be another person.`);
    // One word would match that word everywhere (titles too, where overrides cannot reveal it): "Will", "Grace".
    if (!n.includes(' ')) throw new Error(`"${n}": enter a full name (first and last name), not a single word.`);
  }
  const added = await addExtraPeople(deps.kvs, caseId, clean);
  if (added.length) {
    await audit(deps, caseId, who, 'known people added', undefined, undefined, added);
    await packChanged(deps, caseId);
  }
  return { added, people: await loadExtraPeople(deps.kvs, caseId) };
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s: unknown): s is string => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s));
export async function setPause(caseId: string, pauses: Pause[], who: string, deps: ReviewDeps): Promise<Case> {
  const c = await requireOpenCase(deps.kvs, caseId);
  if (!Array.isArray(pauses)) throw new Error('Invalid pause list.');
  const clean: Pause[] = pauses.map((p) => {
    if (!p || !['id', 'clarification', 'fee'].includes(p.kind) || !validDate(p.requestedOn) || (p.receivedOn !== undefined && (!validDate(p.receivedOn) || p.receivedOn < p.requestedOn))) {
      throw new Error('Invalid pause: use a kind of id, clarification or fee, ISO dates, and a reply on or after the request.');
    }
    return { kind: p.kind, requestedOn: p.requestedOn, ...(p.receivedOn !== undefined ? { receivedOn: p.receivedOn } : {}) };
  });
  const next = await updateCase(deps.kvs, caseId, { pauses: clean });
  await audit(deps, caseId, who, 'pause', undefined, c.pauses, clean);
  return next;
}
export async function setExtended(caseId: string, extended: boolean, who: string, deps: ReviewDeps): Promise<Case> {
  const c = await requireOpenCase(deps.kvs, caseId);
  if (typeof extended !== 'boolean') throw new Error('Invalid extension flag.');
  const next = await updateCase(deps.kvs, caseId, { extended });
  await audit(deps, caseId, who, 'extended', undefined, c.extended, extended);
  return next;
}

// ---------- proposals ----------
export async function resolveProposal(caseId: string, proposalId: string, accept: boolean, who: string, deps: ReviewDeps): Promise<void> {
  const c = await requireOpenCase(deps.kvs, caseId);
  const p: Proposal | undefined = (await listProposals(deps.kvs, caseId)).find((x) => x.id === proposalId);
  if (!p) throw new Error('Suggestion not found.');
  if (p.status !== 'pending') throw new Error(`This suggestion was already ${p.status}.`);
  if (accept) {
    // Validate everything first, then apply. Effects are idempotent, so a crash before the status write is safe to retry.
    if (p.kind === 'not-subject' || p.kind === 'exemption') {
      const target = p.itemId ? await getItem(deps.kvs, caseId, p.itemId) : undefined;
      if (!target) throw new Error('This suggestion is about a result that is not in this case.');
      // Its evidence came from an item this reader cannot see, so they cannot accept it (rejecting is fine).
      if (!(await canSeeItem(deps, caseId, target))) throw new Error("You cannot accept a suggestion about a page you cannot open.");
    }
    if (p.kind === 'alias') {
      const alias = (p.payload.alias ?? '').trim();
      if (!alias || alias.length > 200) throw new Error('This suggestion has no usable name.');
      if (![...c.subject.fullNames, ...c.subject.aliases].some((n) => n.toLowerCase() === alias.toLowerCase())) {
        await updateCase(deps.kvs, caseId, { subject: { ...c.subject, aliases: [...c.subject.aliases, alias] } });
        await audit(deps, caseId, who, 'alias-added', undefined, { aliases: c.subject.aliases }, { aliases: [...c.subject.aliases, alias], proposalId });
        await packChanged(deps, caseId);
      }
    } else if (p.kind === 'not-subject') {
      // Never mark the subject confirmed here; a not-subject accept is the opposite of a confirmation.
      await writeDecision(deps, c, p.itemId!, 'withhold', 'not about subject', who);
    } else if (p.kind === 'exemption') {
      await writeDecision(deps, c, p.itemId!, 'withhold', validateReason(c.regime, p.payload.exemptionType), who);
    } else if (p.kind === 'cover-letter') {
      const text = (p.payload.text ?? '').trim();
      if (!text) throw new Error('This suggestion has no letter text.');
      await updateCase(deps.kvs, caseId, { coverLetter: text });
      await audit(deps, caseId, who, 'cover-letter', undefined, { coverLetter: c.coverLetter ?? null }, { coverLetter: text, proposalId });
      await packChanged(deps, caseId);
    }
  }
  const after = await setProposalStatus(deps.kvs, caseId, proposalId, accept ? 'accepted' : 'rejected');
  await audit(deps, caseId, who, accept ? 'proposal-accepted' : 'proposal-rejected', p.itemId, { status: 'pending', kind: p.kind }, { status: after.status, kind: p.kind, proposalId });
}
