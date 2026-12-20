import type { ConfluenceWriteApi, SpaceOption } from '../confluenceApi';
import type { KvsLike } from '../store/kvs';
import type { Case, HoldEvent, Item, Proposal, SearchRun } from '../store/types';
import type { Deadline, Pause, Regime, SubjectProfile } from '../engine/types';
import { computeDeadline } from '../engine/deadline';
import { createCase, getActiveCase, listCases } from '../store/cases';
import { getSettings } from '../store/settings';
import { getItem, listItems } from '../store/items';
import { loadSpans } from '../store/spans';
import { listHoldEvents } from '../store/holdEvents';
import { listSearchRuns } from '../store/searchRuns';
import { isPackStale } from '../store/stale';
import { loadExtraPeople } from '../store/people';
import { runSearch, type SearchProgress } from '../services/search';
import { addCasePeople, canSeeItem, confirmSubject, decide, getItemView, resolveProposal, setExtended, setOverride, setPause, setPolicy, setSubject, unresolvedReason, withholdReasons, type ReviewDeps } from '../services/review';
import { checkDriftPage, isGoneEvent, type DriftPage } from '../services/hold';
import { listProposals } from '../store/proposals';
import { closeCase, type CloseResult } from '../services/closeCase';
import { buildPack, PackBlocked, PackPageMissing, type PackResult } from '../services/packService';
import type { GuardRefusal } from '../guarded';
import { ConfluenceError } from '../confluenceApi';
import type { Decision } from '../store/types';

type Req<P> = { payload: P; context: { accountId?: string } };
/** guardedResolver: a refusal comes back as a GuardRefusal result (see guarded.ts), never a throw. */
type Guard = <R extends { context?: { accountId?: string } }, T>(h: (req: R) => Promise<T> | T) => (req: R) => Promise<T | GuardRefusal>;

/** `api` runs as the calling user (reads and pack writes); only the all-spaces list uses the app. */
export interface HandlerDeps { guardedResolver: Guard; kvs: KvsLike; api: () => ConfluenceWriteApi }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const strings = (v: unknown, what: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`Invalid ${what}: expected a list of text values.`);
  return (v as string[]).map((s) => s.trim()).filter(Boolean);
};

/** Builds the subject profile from untrusted UI input: only known fields, all strings. */
function parseSubject(v: unknown): SubjectProfile {
  if (typeof v !== 'object' || v === null) throw new Error('Invalid subject.');
  const o = v as Record<string, unknown>;
  const fullNames = strings(o.fullNames, 'full names');
  if (fullNames.length === 0) throw new Error('Enter at least one full name for the requester.');
  const s: SubjectProfile = { fullNames, aliases: strings(o.aliases, 'aliases'), emails: strings(o.emails, 'emails'), ids: strings(o.ids, 'IDs') };
  if (typeof o.accountId === 'string' && o.accountId.trim()) s.accountId = o.accountId.trim();
  if (typeof o.firstName === 'string' && o.firstName.trim()) s.firstName = o.firstName.trim();
  return s;
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v) throw new Error(`Invalid ${what}.`);
  return v;
};
/** One row of the Desk's item list: pointers and review state only (no text, spans, overrides or snapshot keys). */
export interface ItemSummary {
  contentId: string; type: Item['type']; title: string; spaceKey: string; location?: 'footer' | 'inline'; parentId?: string;
  reasons: Item['reasons']; pinnedVersion: number; createdAfterRequest: boolean;
  decision: Decision; withholdReason?: string; requesterReason?: string; ambiguous: boolean; ambiguousConfirmed: boolean;
  /** Why the item cannot be disclosed yet (unresolvedReason), e.g. "matched by search, no highlight found". */
  unresolved?: string; unavailable?: string; specialHints: string[];
  /** A hold snapshot of the request-time version exists. */
  held: boolean; overrideCount: number;
}
export interface CaseDetail { case: Case; /** Days after closing that the case data is deleted (Settings). */ retentionDays: number; deadline: Deadline; withholdReasons: string[]; hold: { events: number; gone: number }; packStale: boolean; /** Third-party names added to the case by hand (or the sample's colleagues), redacted like names found by the search. */ extraPeople: string[] }
export type PackStatus =
  | { built: false; stale: false }
  | { built: true; packBuiltAt?: string; stale: boolean; page?: { id: string; url?: string }; pageMissing?: true; pageError?: string };

const deadlineOf = (c: Case) => computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended });
const holdCounts = (events: HoldEvent[]) => ({ events: events.length, gone: events.filter(isGoneEvent).length });
const optCursor = (v: unknown): string | undefined => {
  if (v !== undefined && typeof v !== 'string') throw new Error('Invalid cursor.');
  return v as string | undefined;
};

const caller = (req: { context: { accountId?: string } }) => req.context.accountId as string; // guard has verified it

/** Resolver bodies. Every one is wrapped in guardedResolver; identity is always context.accountId. */
export function makeHandlers(deps: HandlerDeps) {
  const { guardedResolver: guard, kvs } = deps;
  const review = (): ReviewDeps => ({ kvs, api: deps.api() });
  const activeCase = async (v: unknown): Promise<Case> => {
    const c = await getActiveCase(kvs, str(v, 'caseId'));
    if (!c) throw new Error('Case not found.');
    return c;
  };
  return {
    createCase: guard(async (req: Req<{ subject?: unknown; receivedOn?: unknown; regime?: unknown }>): Promise<Case> => {
      const p = req.payload ?? {};
      if (typeof p.receivedOn !== 'string' || !ISO_DATE.test(p.receivedOn) || Number.isNaN(Date.parse(p.receivedOn))) throw new Error('Invalid receivedOn: use YYYY-MM-DD.');
      if (p.regime !== undefined && p.regime !== 'EU' && p.regime !== 'UK') throw new Error('Invalid regime: use EU or UK.');
      const settings = await getSettings(kvs);
      return createCase(kvs, {
        ownerAccountId: caller(req),
        subject: parseSubject(p.subject),
        regime: (p.regime as Regime | undefined) ?? settings.defaultRegime,
        receivedOn: p.receivedOn,
        pauses: [],
        extended: false,
        policy: { discloseStaffNames: settings.discloseStaffNamesDefault },
      });
    }),

    listCases: guard(async (_req: Req<unknown>) => {
      const cases = (await listCases(kvs)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const out = [];
      for (const c of cases) { // sequential: one prefix query per case
        const d = deadlineOf(c);
        const h = holdCounts(await listHoldEvents(kvs, c.id));
        out.push({ id: c.id, status: c.status, regime: c.regime, receivedOn: c.receivedOn, subjectName: c.subject.fullNames[0] ?? '', ownerAccountId: c.ownerAccountId, createdAt: c.createdAt, dueOn: d.dueOn, finalDueOn: d.finalDueOn, holdEvents: h.events, holdGone: h.gone });
      }
      return out;
    }),

    /** The workspace header: case record, deadline, regime's withhold reasons, hold alert counts, pack staleness (isPackStale). */
    getCase: guard(async (req: Req<{ caseId?: unknown }>): Promise<CaseDetail> => {
      const c = await activeCase((req.payload ?? {}).caseId);
      return {
        case: c,
        retentionDays: (await getSettings(kvs)).retentionDays,
        deadline: deadlineOf(c),
        withholdReasons: withholdReasons(c.regime),
        hold: holdCounts(await listHoldEvents(kvs, c.id)),
        packStale: c.packBuiltAt ? await isPackStale(kvs, c.id, c.packBuiltAt) : false,
        extraPeople: await loadExtraPeople(kvs, c.id),
      };
    }),

    /** The Review tab's list. Ambiguity reads stored spans through loadSpans, so chunked items count too. */
    listItems: guard(async (req: Req<{ caseId?: unknown }>): Promise<ItemSummary[]> => {
      const c = await activeCase((req.payload ?? {}).caseId);
      const items = (await listItems(kvs, c.id)).sort((a, b) => a.title.localeCompare(b.title) || a.contentId.localeCompare(b.contentId));
      const out: ItemSummary[] = [];
      for (const i of items) {
        const un = unresolvedReason(i);
        out.push({
          contentId: i.contentId, type: i.type, title: i.title, spaceKey: i.spaceKey,
          ...(i.location ? { location: i.location } : {}), ...(i.parentId ? { parentId: i.parentId } : {}),
          reasons: i.reasons, pinnedVersion: i.pinnedVersion, createdAfterRequest: i.createdAfterRequest,
          decision: i.decision, ...(i.withholdReason ? { withholdReason: i.withholdReason } : {}), ...(i.requesterReason ? { requesterReason: i.requesterReason } : {}),
          ambiguous: (await loadSpans(kvs, i)).some((s) => s.type === 'subject_ambiguous'), ambiguousConfirmed: i.ambiguousConfirmed,
          ...(un ? { unresolved: un } : {}), ...(i.unavailable ? { unavailable: i.unavailable } : {}),
          specialHints: i.specialHints ?? [], held: !!i.snapshotKeys?.length, overrideCount: i.overrides.length,
        });
      }
      return out;
    }),

    listHoldEvents: guard(async (req: Req<{ caseId?: unknown }>): Promise<HoldEvent[]> => listHoldEvents(kvs, (await activeCase((req.payload ?? {}).caseId)).id)),

    listSearchRuns: guard(async (req: Req<{ caseId?: unknown }>): Promise<SearchRun[]> => listSearchRuns(kvs, (await activeCase((req.payload ?? {}).caseId)).id)),

    /**
     * Desk-load safety net, one bounded page, read AS THE USER with reader 'user': a 404 is only
     * reported in `notVisible` ("not visible to you"), never persisted. Loop on `next`.
     */
    checkDriftPage: guard(async (req: Req<{ caseId?: unknown; cursor?: unknown; max?: unknown }>): Promise<DriftPage> => {
      const p = req.payload ?? {};
      const cursor = optCursor(p.cursor);
      const c = await activeCase(p.caseId);
      const max = typeof p.max === 'number' && Number.isInteger(p.max) && p.max > 0 ? Math.min(p.max, 25) : undefined;
      return checkDriftPage(c.id, { kvs, api: deps.api() }, { reader: 'user', ...(cursor !== undefined ? { cursor } : {}), ...(max ? { max } : {}) });
    }),

    /** Pack tab: built?, out of date (isPackStale against packBuiltAt), and the page link, read as the user (404 = missing or not visible). */
    getPackStatus: guard(async (req: Req<{ caseId?: unknown }>): Promise<PackStatus> => {
      const c = await activeCase((req.payload ?? {}).caseId);
      if (!c.packPageId) return { built: false, stale: false };
      const base = { built: true as const, ...(c.packBuiltAt ? { packBuiltAt: c.packBuiltAt } : {}), stale: c.packBuiltAt ? await isPackStale(kvs, c.id, c.packBuiltAt) : false };
      try {
        const page = await deps.api().getPage(c.packPageId);
        return { ...base, page: { id: page.id, ...(page.url ? { url: page.url } : {}) } };
      } catch (e) {
        if (e instanceof ConfluenceError && e.status === 404) return { ...base, pageMissing: true };
        return { ...base, page: { id: c.packPageId }, pageError: e instanceof Error ? e.message : String(e) };
      }
    }),

    /** Space picker for the first pack build: keys the caller can see (asUser), personal spaces last. */
    listSpaces: guard(async (_req: Req<unknown>): Promise<SpaceOption[]> => {
      const api = deps.api();
      const all = api.listSpaceOptionsAsUser ? await api.listSpaceOptionsAsUser() : (await api.listSpacesAsUser()).map((key) => ({ key, name: key }));
      const seen = new Set<string>();
      const spaces = all.filter((s) => !seen.has(s.key) && seen.add(s.key));
      return spaces.sort((a, b) => Number(a.key.startsWith('~')) - Number(b.key.startsWith('~')) || a.name.localeCompare(b.name));
    }),

    /** Identifiers editor (Search tab). */
    setSubject: guard(async (req: Req<{ caseId?: unknown; subject?: unknown }>): Promise<Case> => {
      const p = req.payload ?? {};
      return setSubject(str(p.caseId, 'caseId'), parseSubject(p.subject), caller(req), review());
    }),

    /** Search tab: add third-party names the search cannot learn from authors or @mentions (add-only, audited). */
    addKnownPeople: guard(async (req: Req<{ caseId?: unknown; names?: unknown }>): Promise<{ added: string[]; people: string[] }> => {
      const p = req.payload ?? {};
      return addCasePeople(str(p.caseId, 'caseId'), p.names, caller(req), { kvs });
    }),

    runSearch: guard(async (req: Req<{ caseId?: unknown; cursor?: unknown }>): Promise<SearchProgress> => {
      const p = req.payload ?? {};
      if (typeof p.caseId !== 'string') throw new Error('Invalid caseId.');
      if (p.cursor !== undefined && typeof p.cursor !== 'string') throw new Error('Invalid cursor.');
      if (!(await getActiveCase(kvs, p.caseId))) throw new Error('Case not found.');
      return runSearch(p.caseId, caller(req), { kvs, api: deps.api() }, p.cursor);
    }),

    getItemView: guard(async (req: Req<{ caseId?: unknown; contentId?: unknown }>) => {
      const p = req.payload ?? {};
      return getItemView(str(p.caseId, 'caseId'), str(p.contentId, 'contentId'), review());
    }),

    decide: guard(async (req: Req<{ caseId?: unknown; contentId?: unknown; decision?: unknown; reason?: unknown; requesterReason?: unknown }>) => {
      const p = req.payload ?? {};
      if (p.decision !== 'unreviewed' && p.decision !== 'disclose' && p.decision !== 'withhold') throw new Error('Invalid decision.');
      if (p.reason !== undefined && typeof p.reason !== 'string') throw new Error('Invalid reason.');
      if (p.requesterReason !== undefined && typeof p.requesterReason !== 'string') throw new Error('Invalid reason for the requester.');
      return decide(str(p.caseId, 'caseId'), str(p.contentId, 'contentId'), p.decision as Decision, p.reason as string | undefined, caller(req), review(), p.requesterReason as string | undefined);
    }),

    setOverride: guard(async (req: Req<{ caseId?: unknown; contentId?: unknown; start?: unknown; end?: unknown; action?: unknown; reason?: unknown }>) => {
      const p = req.payload ?? {};
      if (typeof p.start !== 'number' || typeof p.end !== 'number') throw new Error('Invalid override range.');
      if (p.action !== 'redact' && p.action !== 'reveal' && p.action !== 'clear') throw new Error('Invalid override action.');
      if (p.reason !== undefined && typeof p.reason !== 'string') throw new Error('Invalid reason.');
      return setOverride(str(p.caseId, 'caseId'), str(p.contentId, 'contentId'), { start: p.start, end: p.end, action: p.action }, p.reason as string | undefined, caller(req), review());
    }),

    confirmSubject: guard(async (req: Req<{ caseId?: unknown; contentId?: unknown }>) => {
      const p = req.payload ?? {};
      return confirmSubject(str(p.caseId, 'caseId'), str(p.contentId, 'contentId'), caller(req), review());
    }),

    setPolicy: guard(async (req: Req<{ caseId?: unknown; discloseStaffNames?: unknown }>) => {
      const p = req.payload ?? {};
      if (typeof p.discloseStaffNames !== 'boolean') throw new Error('Invalid policy.');
      return setPolicy(str(p.caseId, 'caseId'), { discloseStaffNames: p.discloseStaffNames }, caller(req), review());
    }),

    setPause: guard(async (req: Req<{ caseId?: unknown; pauses?: unknown }>) => {
      const p = req.payload ?? {};
      return setPause(str(p.caseId, 'caseId'), p.pauses as Pause[], caller(req), review());
    }),

    closeCase: guard(async (req: Req<{ caseId?: unknown }>): Promise<CloseResult> => {
      return closeCase(str((req.payload ?? {}).caseId, 'caseId'), caller(req), { kvs });
    }),

    setExtended: guard(async (req: Req<{ caseId?: unknown; extended?: unknown }>) => {
      const p = req.payload ?? {};
      if (typeof p.extended !== 'boolean') throw new Error('Invalid extension flag.');
      return setExtended(str(p.caseId, 'caseId'), p.extended, caller(req), review());
    }),

    /**
     * Rovo evidence follows per-user visibility. A pending item proposal keeps its quote and
     * rationale only if the caller can see the item (canSeeItem: the item-view rules; one probe per item per
     * call). An alias rationale may quote any item its proposer read, so only the proposer sees it. Resolved
     * proposals are listed without evidence (the Desk shows only their kind and status).
     */
    listProposals: guard(async (req: Req<{ caseId?: unknown }>): Promise<Proposal[]> => {
      const caseId = str((req.payload ?? {}).caseId, 'caseId');
      if (!(await getActiveCase(kvs, caseId))) throw new Error('Case not found.');
      const props = await listProposals(kvs, caseId);
      const rd = review();
      const seen = new Map<string, Promise<boolean>>();
      const visible = (itemId: string) => {
        if (!seen.has(itemId)) seen.set(itemId, getItem(kvs, caseId, itemId).then((it) => (it ? canSeeItem(rd, caseId, it) : false)));
        return seen.get(itemId)!;
      };
      const strip = (p: Proposal, keys: string[]) => Object.fromEntries(Object.entries(p.payload).filter(([k]) => !keys.includes(k)));
      return Promise.all(props.map(async (p): Promise<Proposal> => {
        if (p.status !== 'pending') return p.itemId ? { ...p, payload: strip(p, ['quote', 'rationale']) } : p.kind === 'alias' ? { ...p, payload: strip(p, ['rationale']) } : p;
        if (p.itemId) {
          if (await visible(p.itemId)) return p;
          return { ...p, payload: strip(p, ['quote', 'rationale']), evidenceHidden: 'Quote and reason hidden: this item is not visible to you in Confluence.' };
        }
        if (p.kind === 'alias' && p.byAccountId !== caller(req) && p.payload.rationale !== undefined) {
          return { ...p, payload: strip(p, ['rationale']), evidenceHidden: 'Reason hidden: it may quote pages you cannot read. Only the person who asked Rovo sees it.' };
        }
        return p;
      }));
    }),

    /** Accepting an alias then starts a search for that alias only; the Desk continues it with runSearch(cursor). */
    resolveProposal: guard(async (req: Req<{ caseId?: unknown; proposalId?: unknown; accept?: unknown }>): Promise<{ search?: SearchProgress }> => {
      const p = req.payload ?? {};
      const caseId = str(p.caseId, 'caseId');
      const proposalId = str(p.proposalId, 'proposalId');
      if (typeof p.accept !== 'boolean') throw new Error('Invalid accept flag.');
      const prop = (await listProposals(kvs, caseId)).find((x) => x.id === proposalId);
      await resolveProposal(caseId, proposalId, p.accept, caller(req), review());
      if (p.accept && prop?.kind === 'alias' && prop.payload.alias?.trim()) {
        return { search: await runSearch(caseId, caller(req), { kvs, api: deps.api() }, undefined, { onlyAliases: [prop.payload.alias.trim()] }) };
      }
      return {};
    }),

    /**
     * Builds or rebuilds the case's restricted pack page as the caller. Resumable: while the result is
     * `{done:false, cursor}`, call again with that cursor (and the same spaceKey). `spaceKey` is needed
     * on the first build (and if the pack page has gone); a rebuild updates the same page.
     */
    buildPack: guard(async (req: Req<{ caseId?: unknown; cursor?: unknown; spaceKey?: unknown }>): Promise<PackResult> => {
      const p = req.payload ?? {};
      const caseId = str(p.caseId, 'caseId');
      if (p.cursor !== undefined && typeof p.cursor !== 'string') throw new Error('Invalid cursor.');
      if (p.spaceKey !== undefined && (typeof p.spaceKey !== 'string' || !p.spaceKey.trim())) throw new Error('Invalid spaceKey.');
      if (!(await getActiveCase(kvs, caseId))) throw new Error('Case not found.');
      try {
        return await buildPack(caseId, caller(req), { kvs, api: deps.api() }, {
          ...(p.cursor !== undefined ? { cursor: p.cursor as string } : {}),
          ...(p.spaceKey !== undefined ? { spaceKey: (p.spaceKey as string).trim() } : {}),
        });
      } catch (e) {
        // The two refusals the Desk branches on are results, not thrown text; real failures still throw.
        if (e instanceof PackBlocked) return { done: false, blocked: { blockers: e.blockers } };
        if (e instanceof PackPageMissing) return { done: false, pageMissing: true };
        throw e;
      }
    }),
  };
}
