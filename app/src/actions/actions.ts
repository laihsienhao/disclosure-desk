import type { ConfluenceApi } from '../confluenceApi';
import type { KvsLike } from '../store/kvs';
import type { Case, Item, Proposal } from '../store/types';
import type { FlatText, Span, SpanType } from '../engine/types';
import type { makeGuards } from '../guarded';
import { NotAuthorized } from '../authz';
import { computeDeadline } from '../engine/deadline';
import { detectSpans } from '../engine/detect';
import { redactionSet, renderRedacted } from '../engine/policy';
import { ART15_CHECKLIST, maskPersonalSpaces } from '../engine/pack';
import { addAudit } from '../store/audit';
import { CaseBeingDeleted, getActiveCase } from '../store/cases';
import { getItem, listItems } from '../store/items';
import { addProposal, listProposals } from '../store/proposals';
import { listSearchRuns } from '../store/searchRuns';
import { getSettings } from '../store/settings';
import { loadSpans } from '../store/spans';
import { applyOverrides, loadItemText, type Loaded, type ReviewDeps } from '../services/review';

/**
 * Rovo actions for the Disclosure Assistant. Every handler is wrapped in guardedAction,
 * so it runs only after requireCaseTeam passes for `requestContext.principal.accountId` (never the
 * payload). A refusal throws "Not authorised for this case." Inputs are untrusted model output: they
 * are validated here, and a bad input returns `{ error }` so the agent can correct itself.
 *
 * Actions never change item or case state. The list-* actions read; the propose-* actions and
 * save-cover-letter-draft store PENDING proposals, which only a reviewer can accept in the Desk.
 */
export const ACTION_KEYS = [
  'get-case-brief',
  'list-ambiguous-hits',
  'list-items-for-exemption-review',
  'list-subject-context',
  'propose-alias',
  'propose-not-subject',
  'propose-exemption',
  'draft-cover-letter',
  'save-cover-letter-draft',
] as const;
export type ActionKey = (typeof ACTION_KEYS)[number];

/** The exemption types Rovo may propose. "not about subject" has its own action (propose-not-subject). */
export const EXEMPTION_TYPES = ['legal privilege', 'management forecast', 'negotiations', 'confidential reference'];

/** GDPR / UK GDPR Art. 15(1)(a)–(h): what the cover letter must tell the requester besides the copy of the data. */
export { ART15_CHECKLIST } from '../engine/pack';

export const PAGE_SIZE = { ambiguous: 10, exemption: 5, subject: 10 } as const;
export const LIMITS = {
  exemptionText: 2000,
  ambiguousWindow: 300,
  subjectWindow: 400,
  windowsPerItem: 6,
  quoteMin: 3,
  quoteMax: 500,
  rationaleMax: 1000,
  aliasMax: 60,
  aliasWords: 5,
  letterMax: 20000,
  /** Item texts loaded at once by a list action. */
  concurrency: 4,
  /** A list action starts no new batch after this long; it returns `partial` + `resume` instead. */
  budgetMs: 12_000,
} as const;

type GuardedAction = ReturnType<typeof makeGuards>['guardedAction'];
export interface ActionDeps { guardedAction: GuardedAction; kvs: KvsLike; api: () => ConfluenceApi; now?: () => string; /** ms clock for the time budget (tests). */ clock?: () => number; budgetMs?: number }
export type ActionPayload = Record<string, unknown>;
export interface ActionContext { principal?: { accountId?: string } }
export type ActionResult = Record<string, unknown>;
export type ActionHandler = (payload: ActionPayload, requestContext: ActionContext) => Promise<ActionResult>;

/** A bad input or a refusal the agent should explain or correct: returned as `{ error }`, never thrown. */
class InputError extends Error {}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CONTACT: SpanType[] = ['tp_email', 'tp_phone', 'tp_id'];
const sortItems = (items: Item[]) => items.sort((a, b) => a.title.localeCompare(b.title) || a.contentId.localeCompare(b.contentId));

function caseIdOf(v: unknown): string {
  if (typeof v !== 'string' || !ID.test(v.trim())) throw new InputError('Invalid case id: use the case ID from the Desk (letters, digits, "-" or "_").');
  return v.trim();
}
function itemIdOf(v: unknown): string {
  if (typeof v !== 'string' || !ID.test(v.trim())) throw new InputError('Invalid itemId: use an itemId returned by one of the list actions.');
  return v.trim();
}
function pageOf(v: unknown): number {
  if (v === undefined || v === null || v === '') return 1;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 10000) throw new InputError('Invalid page: use a whole number starting at 1.');
  return n;
}
/** Offset within the page to resume from (after a `partial` result): 0 to pageSize - 1. */
function fromOf(v: unknown, size: number): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0 || n >= size) throw new InputError(`Invalid from: use the resume.from value of a partial result (0 to ${size - 1}).`);
  return n;
}
function textOf(v: unknown, what: string, min: number, max: number): string {
  if (typeof v !== 'string') throw new InputError(`Invalid ${what}: expected text.`);
  const s = v.trim();
  if (s.length < min) throw new InputError(`The ${what} is empty or too short.`);
  if (s.length > max) throw new InputError(`The ${what} is too long (at most ${max} characters).`);
  return s;
}

/** Personal-space keys (`~<accountId>`) identify a person: Rovo sees "[personal space]" instead. */
const spaceOf = (key: string) => (key ? maskPersonalSpaces(key) : '');
/**
 * The same masking for titles and item text, keeping sentence punctuation that follows a key
 * ("~abc." -> "[personal space]."). Over-masks a "~" before digits (e.g. "~30"), which is the safe side.
 */
const PERSONAL_IN_TEXT = /~[A-Za-z0-9][^\s,;()"'\\]*/g;
export const maskSpacesInText = (s: string): string =>
  s.replace(PERSONAL_IN_TEXT, (m) => `[personal space]${/[.:!?]+$/.exec(m)?.[0] ?? ''}`);
function spaceSummary(keys: string[]): string[] {
  const all = [...new Set(keys.filter(Boolean))];
  const named = all.filter((k) => !k.startsWith('~')).sort();
  const n = all.length - named.length;
  return [...named, ...(n ? [`${n} personal space${n === 1 ? '' : 's'}`] : [])];
}

/** Whitespace-insensitive exact match: runs of whitespace compare equal, every other character must match. Offsets are in `text`. */
export function findQuote(text: string, quote: string): { start: number; end: number } | undefined {
  const q = quote.trim().replace(/\s+/g, ' ');
  if (!q) return undefined;
  let norm = '';
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) {
      if (norm.endsWith(' ')) continue;
      norm += ' ';
    } else norm += text[i];
    map.push(i);
  }
  const at = norm.indexOf(q);
  if (at < 0) return undefined;
  return { start: map[at]!, end: map[at + q.length - 1]! + 1 };
}

/**
 * Context windows of about `size` characters centred on each span (shifted inward at the text's
 * edges), merged where they overlap. At most `max` windows; `more` counts the rest.
 */
export function contextWindows(text: string, spans: Span[], size: number, max: number): { windows: string[]; more: number } {
  const ranges: [number, number][] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const want = Math.max(size, s.end - s.start);
    const pad = Math.floor((want - (s.end - s.start)) / 2);
    const start = Math.max(0, Math.min(s.start - pad, text.length - want));
    const end = Math.min(text.length, start + want);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return { windows: ranges.slice(0, max).map(([a, b]) => text.slice(a, b)), more: Math.max(0, ranges.length - max) };
}

/** The quote as the reviewer would see it in the item: the item's current redaction (policy + overrides), clipped to the quote. */
function redactQuote(c: Case, item: Item, l: Extract<Loaded, { kind: 'ok' }>, at: { start: number; end: number }): string {
  const { apply } = applyOverrides(l.spans, item.overrides, l.flat.text.length);
  const clipped = redactionSet(l.spans, c.policy, apply)
    .filter((s) => s.start < at.end && s.end > at.start)
    .map((s) => ({ start: Math.max(s.start, at.start) - at.start, end: Math.min(s.end, at.end) - at.start, type: s.type }));
  return renderRedacted({ text: l.flat.text.slice(at.start, at.end), mentions: [] }, clipped);
}

/** Free text written by the model: contact details (emails, phones, ID numbers) are masked; names stay, since the rationale is about who is who. */
async function maskContacts(kvs: KvsLike, c: Case, s: string): Promise<string> {
  const flat: FlatText = { text: s, mentions: [] };
  const { idPatterns } = await getSettings(kvs);
  const spans = detectSpans(flat, c.subject, { knownPeople: [], idPatterns }).filter((x) => CONTACT.includes(x.type));
  return renderRedacted(flat, spans);
}

const HIGHLIGHTS_INCOMPLETE = 'stored highlights incomplete (re-run the search)';
const LOAD_FAILED = 'the request-time text could not be loaded';
const unavailableReason = (l: Loaded): string | undefined =>
  l.kind === 'notVisible' ? 'not visible to you' : l.kind === 'none' ? LOAD_FAILED : undefined;

export function makeActions(deps: ActionDeps): Record<ActionKey, ActionHandler> {
  const { kvs } = deps;
  const now = () => (deps.now ?? (() => new Date().toISOString()))();
  const clock = deps.clock ?? (() => Date.now());
  const budget = deps.budgetMs ?? LIMITS.budgetMs;
  const review = (): ReviewDeps => ({ kvs, api: deps.api(), ...(deps.now ? { now: deps.now } : {}) });

  async function loadCase(payload: ActionPayload): Promise<Case> {
    const id = caseIdOf(payload.caseId);
    const c = await getActiveCase(kvs, id);
    if (!c) throw new InputError(`Case ${id} not found.`);
    return c;
  }
  const requireOpen = (c: Case) => {
    if (c.status === 'closed') throw new InputError('This case is closed; no new suggestions can be stored.');
  };
  const audit = (c: Case, who: string, what: string, after: unknown, itemId?: string) =>
    addAudit(kvs, { caseId: c.id, at: now(), who, what, ...(itemId ? { itemId } : {}), after });

  /** Stored spans (through loadSpans), or undefined if they cannot be loaded: one bad item never fails the call. */
  const storedSpans = async (i: Item): Promise<Span[] | undefined> => {
    try { return await loadSpans(kvs, i); } catch { return undefined; }
  };
  /**
   * Items whose stored spans include `type`, plus a filter. An item whose spans cannot be loaded is kept
   * and flagged (never silently dropped). Stable order, so pages do not shift.
   */
  async function itemsWithSpan(c: Case, type: SpanType, keep: (i: Item) => boolean = () => true): Promise<{ item: Item; broken?: true }[]> {
    const out: { item: Item; broken?: true }[] = [];
    for (const i of sortItems(await listItems(kvs, c.id))) {
      if (!keep(i)) continue;
      const spans = await storedSpans(i);
      if (!spans) out.push({ item: i, broken: true });
      else if (spans.some((s) => s.type === type)) out.push({ item: i });
    }
    return out;
  }

  /**
   * Runs `fn` over the page's items from `from`, `LIMITS.concurrency` at a time. Before each batch after
   * the first, it checks the time budget (from `t0`, the call's start) and stops early, reporting where.
   * `fn` failures become the `fallback` row.
   */
  async function runPage<T, R>(rows: T[], from: number, t0: number, fn: (r: T) => Promise<R>, fallback: (r: T) => R): Promise<{ out: R[]; stoppedAt?: number }> {
    const out: R[] = [];
    for (let k = from; k < rows.length; k += LIMITS.concurrency) {
      if (k > from && clock() - t0 >= budget) return { out, stoppedAt: k };
      out.push(...(await Promise.all(rows.slice(k, k + LIMITS.concurrency).map(async (r) => { try { return await fn(r); } catch { return fallback(r); } }))));
    }
    return { out };
  }
  /** Paging fields; a partial page carries `resume` (call again with the same page and `from`) instead of `nextPage`. */
  const pageResult = (total: number, page: number, size: number, stoppedAt: number | undefined) => {
    const meta = pageMeta(total, page, size);
    if (stoppedAt === undefined) return meta;
    const { nextPage: _n, ...rest } = meta;
    return { ...rest, partial: true, resume: { page, from: stoppedAt }, note: 'Time budget reached: call again with the same page and from = resume.from for the rest of this page.' };
  };
  const isOpenAmbiguity = (i: Item) => !i.ambiguousConfirmed && i.decision !== 'withhold';

  const pageMeta = (total: number, page: number, size: number) => {
    const totalPages = Math.max(1, Math.ceil(total / size));
    return { page, pageSize: size, totalItems: total, totalPages, ...(page < totalPages ? { nextPage: page + 1 } : {}) };
  };
  const itemBase = (i: Item) => ({
    itemId: i.contentId, title: maskSpacesInText(i.title), type: i.type, space: spaceOf(i.spaceKey), pinnedVersion: i.pinnedVersion, decision: i.decision,
  });

  /** Windows around the spans of `type`: detected now, else the stored ones (same pinned text). */
  async function windowsFor(c: Case, i: Item, l: Loaded, type: SpanType, size: number) {
    if (l.kind !== 'ok') return { windows: [] as string[], textUnavailable: unavailableReason(l) };
    let spans = l.spans.filter((s) => s.type === type);
    if (!spans.length) spans = ((await storedSpans(i)) ?? []).filter((s) => s.type === type && s.end <= l.flat.text.length);
    const { windows, more } = contextWindows(l.flat.text, spans, size, LIMITS.windowsPerItem);
    return { windows: windows.map(maskSpacesInText), ...(more ? { moreWindows: more } : {}) };
  }
  /** A list row with windows: flagged rows skip the read; any failure becomes a "could not be loaded" row. */
  const windowRows = (c: Case, type: SpanType, size: number) => ({
    fn: async (r: { item: Item; broken?: true }) => (r.broken
      ? { ...itemBase(r.item), windows: [] as string[], textUnavailable: HIGHLIGHTS_INCOMPLETE }
      : { ...itemBase(r.item), ...(await windowsFor(c, r.item, await loadItemText(review(), c, r.item), type, size)) }),
    fallback: (r: { item: Item }) => ({ ...itemBase(r.item), windows: [] as string[], textUnavailable: LOAD_FAILED }),
  });

  async function propose(c: Case, who: string, p: Omit<Proposal, 'id' | 'status' | 'caseId' | 'byAccountId' | 'at'>, same: (x: Proposal) => boolean): Promise<ActionResult> {
    const dup = (await listProposals(kvs, c.id)).find((x) => x.status === 'pending' && x.kind === p.kind && same(x));
    if (dup) return { proposalId: dup.id, status: 'pending', kind: dup.kind, duplicate: true, message: 'The same suggestion is already waiting for the reviewer; it was not stored again.' };
    const prop = await addProposal(kvs, { caseId: c.id, byAccountId: who, at: now(), ...p });
    await audit(c, who, 'rovo-proposal', { proposalId: prop.id, kind: prop.kind }, prop.itemId);
    return { proposalId: prop.id, status: 'pending', kind: prop.kind, message: 'Stored as a suggestion. The reviewer accepts or rejects it in the Desk; nothing in the case has changed.' };
  }

  /** propose-not-subject / propose-exemption: the item must be in the case and the quote in its pinned text. */
  async function evidence(c: Case, payload: ActionPayload): Promise<{ item: Item; quote: string; rationale: string }> {
    const itemId = itemIdOf(payload.itemId);
    const quoteIn = textOf(payload.quote, 'quote', LIMITS.quoteMin, LIMITS.quoteMax);
    const rationaleIn = textOf(payload.rationale, 'rationale', 1, LIMITS.rationaleMax);
    const item = await getItem(kvs, c.id, itemId);
    if (!item) throw new InputError(`Item ${itemId} is not in this case. Use an itemId returned by the list actions.`);
    const l = await loadItemText(review(), c, item);
    if (l.kind !== 'ok') throw new InputError(`The quote cannot be checked: the item's text is ${unavailableReason(l)}.`);
    const at = findQuote(l.flat.text, quoteIn);
    if (!at) throw new InputError('The quote is not in the item\'s request-time text. Copy the exact words from the list action output.');
    return { item, quote: redactQuote(c, item, l, at), rationale: await maskContacts(kvs, c, rationaleIn) };
  }

  const handlers: Record<ActionKey, (p: ActionPayload, who: string) => Promise<ActionResult>> = {
    'get-case-brief': async (p, who) => {
      const c = await loadCase(p);
      const items = await listItems(kvs, c.id);
      const d = computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended });
      let ambiguousUnconfirmed = 0;
      let highlightsIncomplete = 0;
      for (const i of items) {
        const spans = await storedSpans(i);
        if (!spans) highlightsIncomplete++;
        else if (isOpenAmbiguity(i) && spans.some((s) => s.type === 'subject_ambiguous')) ambiguousUnconfirmed++;
      }
      const pending = (await listProposals(kvs, c.id)).filter((x) => x.status === 'pending').length;
      await audit(c, who, 'rovo-read', { action: 'get-case-brief' });
      return {
        caseId: c.id, status: c.status, regime: c.regime, receivedOn: c.receivedOn,
        deadline: { dueOn: d.dueOn, finalDueOn: d.finalDueOn, extended: c.extended, clockPaused: d.dueOn === '' },
        subject: { fullNames: c.subject.fullNames, aliases: c.subject.aliases, ...(c.subject.firstName ? { firstName: c.subject.firstName } : {}) },
        items: {
          total: items.length,
          unreviewed: items.filter((i) => i.decision === 'unreviewed').length,
          disclosed: items.filter((i) => i.decision === 'disclose').length,
          withheld: items.filter((i) => i.decision === 'withhold').length,
          ambiguousUnconfirmed,
          highlightsIncomplete,
        },
        spaces: spaceSummary(items.map((i) => i.spaceKey)),
        pendingProposals: pending,
        coverLetterAccepted: !!c.coverLetter,
        packBuilt: !!c.packPageId,
        exemptionTypes: EXEMPTION_TYPES,
      };
    },

    'list-ambiguous-hits': async (p, who) => {
      const t0 = clock();
      const c = await loadCase(p);
      const page = pageOf(p.page);
      const from = fromOf(p.from, PAGE_SIZE.ambiguous);
      const all = await itemsWithSpan(c, 'subject_ambiguous', isOpenAmbiguity);
      const slice = all.slice((page - 1) * PAGE_SIZE.ambiguous, page * PAGE_SIZE.ambiguous);
      const rows = windowRows(c, 'subject_ambiguous', LIMITS.ambiguousWindow);
      const { out, stoppedAt } = await runPage(slice, from, t0, rows.fn, rows.fallback);
      await audit(c, who, 'rovo-read', { action: 'list-ambiguous-hits', page, from, itemIds: out.map((r) => r.itemId) });
      return { caseId: c.id, subjectFirstName: c.subject.firstName ?? '', ...pageResult(all.length, page, PAGE_SIZE.ambiguous, stoppedAt), items: out };
    },

    'list-items-for-exemption-review': async (p, who) => {
      const t0 = clock();
      const c = await loadCase(p);
      const page = pageOf(p.page);
      const from = fromOf(p.from, PAGE_SIZE.exemption);
      const all = sortItems((await listItems(kvs, c.id)).filter((i) => i.decision !== 'withhold'));
      const slice = all.slice((page - 1) * PAGE_SIZE.exemption, page * PAGE_SIZE.exemption);
      const base = (i: Item) => ({ ...itemBase(i), specialHints: i.specialHints ?? [] });
      const none = (i: Item, why: string | undefined) => ({ ...base(i), text: '', textLength: 0, truncated: false, textUnavailable: why });
      const { out, stoppedAt } = await runPage(slice, from, t0, async (i) => {
        const l = await loadItemText(review(), c, i);
        if (l.kind !== 'ok') return none(i, unavailableReason(l));
        const text = maskSpacesInText(l.flat.text);
        return { ...base(i), text: text.slice(0, LIMITS.exemptionText), textLength: text.length, truncated: text.length > LIMITS.exemptionText };
      }, (i) => none(i, LOAD_FAILED));
      await audit(c, who, 'rovo-read', { action: 'list-items-for-exemption-review', page, from, itemIds: out.map((r) => r.itemId) });
      return { caseId: c.id, regime: c.regime, exemptionTypes: EXEMPTION_TYPES, ...pageResult(all.length, page, PAGE_SIZE.exemption, stoppedAt), items: out };
    },

    'list-subject-context': async (p, who) => {
      const t0 = clock();
      const c = await loadCase(p);
      const page = pageOf(p.page);
      const from = fromOf(p.from, PAGE_SIZE.subject);
      const all = await itemsWithSpan(c, 'subject');
      const slice = all.slice((page - 1) * PAGE_SIZE.subject, page * PAGE_SIZE.subject);
      const rows = windowRows(c, 'subject', LIMITS.subjectWindow);
      const { out, stoppedAt } = await runPage(slice, from, t0, rows.fn, rows.fallback);
      await audit(c, who, 'rovo-read', { action: 'list-subject-context', page, from, itemIds: out.map((r) => r.itemId) });
      return {
        caseId: c.id,
        knownNames: { fullNames: c.subject.fullNames, aliases: c.subject.aliases },
        ...pageResult(all.length, page, PAGE_SIZE.subject, stoppedAt), items: out,
      };
    },

    'propose-alias': async (p, who) => {
      const c = await loadCase(p);
      requireOpen(c);
      if (typeof p.alias !== 'string') throw new InputError('Invalid alias: expected text.');
      if (/[\r\n\t]/.test(p.alias)) throw new InputError('Invalid alias: one line only.');
      const alias = p.alias.trim().replace(/ +/g, ' ');
      if (alias.length < 2 || alias.length > LIMITS.aliasMax) throw new InputError(`Invalid alias: use 2 to ${LIMITS.aliasMax} characters.`);
      // Seen on a live site: Rovo copied a directory cell ("QA Lead (joined 3 Nov)") as the alias. A phrase search needs the bare phrase as written in prose.
      if (/[\p{N}()[\]{}<>]/u.test(alias) || alias.split(' ').length > LIMITS.aliasWords) {
        throw new InputError(`Invalid alias: propose the bare name, initials or role title as colleagues write it in prose (for example "QA lead" or "the new QA lead"), without dates, numbers, brackets or directory notes, in at most ${LIMITS.aliasWords} words.`);
      }
      if (!/^[\p{L} .'’-]+$/u.test(alias) || !/\p{L}/u.test(alias)) throw new InputError('Invalid alias: use letters, spaces, apostrophes, hyphens or full stops, with at least one letter.');
      const lower = alias.toLowerCase();
      if ([...c.subject.fullNames, ...c.subject.aliases].some((n) => n.trim().toLowerCase() === lower)) throw new InputError('That name is already one of the subject\'s names or aliases.');
      if (c.subject.firstName && c.subject.firstName.toLowerCase() === lower) throw new InputError('The first name alone is ambiguous and is already searched separately; propose a fuller variant.');
      const rationale = await maskContacts(kvs, c, textOf(p.rationale, 'rationale', 1, LIMITS.rationaleMax));
      return propose(c, who, { kind: 'alias', payload: { alias, rationale } }, (x) => (x.payload.alias ?? '').trim().toLowerCase() === lower);
    },

    'propose-not-subject': async (p, who) => {
      const c = await loadCase(p);
      requireOpen(c);
      const e = await evidence(c, p);
      return propose(c, who, { kind: 'not-subject', itemId: e.item.contentId, payload: { quote: e.quote, rationale: e.rationale } }, (x) => x.itemId === e.item.contentId);
    },

    'propose-exemption': async (p, who) => {
      const c = await loadCase(p);
      requireOpen(c);
      const type = typeof p.exemptionType === 'string' ? p.exemptionType.trim().toLowerCase().replace(/\s+/g, ' ') : '';
      if (!EXEMPTION_TYPES.includes(type)) {
        throw new InputError(`Invalid exemptionType: use one of ${EXEMPTION_TYPES.join(', ')}. For content not about the subject, use propose-not-subject.`);
      }
      const e = await evidence(c, p);
      return propose(c, who, { kind: 'exemption', itemId: e.item.contentId, payload: { exemptionType: type, quote: e.quote, rationale: e.rationale } },
        (x) => x.itemId === e.item.contentId && x.payload.exemptionType === type);
    },

    'draft-cover-letter': async (p, who) => {
      const c = await loadCase(p);
      const items = await listItems(kvs, c.id);
      const d = computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended });
      const withheldByReason: Record<string, number> = {};
      for (const i of items.filter((x) => x.decision === 'withhold')) {
        // Free-text reasons are bucketed: their text may name people.
        const r = /^(other|member-state exemption):/s.exec(i.withholdReason ?? '')?.[1] ?? (i.withholdReason || 'no reason recorded');
        withheldByReason[r] = (withheldByReason[r] ?? 0) + 1;
      }
      const runs = (await listSearchRuns(kvs, c.id)).sort((a, b) => a.at.localeCompare(b.at));
      const last = runs[runs.length - 1];
      await audit(c, who, 'rovo-read', { action: 'draft-cover-letter' });
      return {
        facts: {
          caseId: c.id, regime: c.regime, receivedOn: c.receivedOn, dueOn: d.dueOn, finalDueOn: d.finalDueOn, extended: c.extended,
          subjectName: c.subject.fullNames[0] ?? '',
          itemsFound: items.length,
          itemsDisclosed: items.filter((i) => i.decision === 'disclose').length,
          itemsWithheld: items.filter((i) => i.decision === 'withhold').length,
          itemsUnreviewed: items.filter((i) => i.decision === 'unreviewed').length,
          withheldByReason,
          searchedSpaces: last ? spaceSummary(last.coverage.searchedSpaces) : [],
          coverageGaps: last ? spaceSummary(last.coverage.gapSpaces) : [],
          ...(last ? { lastSearchOn: last.at.slice(0, 10) } : {}),
          supervisoryAuthority: c.regime === 'UK' ? 'the Information Commissioner\'s Office (ICO)' : '[the supervisory authority]',
        },
        checklist: ART15_CHECKLIST,
        instructions: [
          'Write the letter in the chat, addressed to the requester, using only these facts.',
          'Cover every checklist element (a) to (h). Where the organisation\'s facts are unknown (purposes, categories, recipients, retention, source, automated decision-making), write a clear placeholder in square brackets, for example [retention period].',
          'Say what was searched, what is enclosed, that some items were withheld and on what grounds, and how to complain.',
          'Do not claim the response is legally compliant. Then call save-cover-letter-draft with the full text for the reviewer.',
        ].join(' '),
      };
    },

    'save-cover-letter-draft': async (p, who) => {
      const c = await loadCase(p);
      requireOpen(c);
      // The letter goes into the pack verbatim once accepted, so third-party contact details are masked (the subject's own are kept).
      const text = await maskContacts(kvs, c, textOf(p.text, 'cover letter text', 1, LIMITS.letterMax));
      return propose(c, who, { kind: 'cover-letter', payload: { text } }, (x) => x.payload.text === text);
    },
  };

  const out = {} as Record<ActionKey, ActionHandler>;
  for (const key of ACTION_KEYS) {
    const guarded = deps.guardedAction(async (payload: ActionPayload, rc: ActionContext): Promise<ActionResult> => {
      try {
        return await handlers[key](payload && typeof payload === 'object' ? payload : {}, rc.principal!.accountId!);
      } catch (e) {
        if (e instanceof InputError || e instanceof CaseBeingDeleted) return { error: e.message };
        throw e;
      }
    });
    out[key] = async (payload, rc) => {
      try { return await guarded(payload, rc); } catch (e) {
        // One refusal text for every guard outcome (not a member, no group, unverified): it reveals nothing.
        if (e instanceof NotAuthorized) throw new NotAuthorized('Not authorised for this case.', e.code);
        throw e;
      }
    };
  }
  return out;
}
