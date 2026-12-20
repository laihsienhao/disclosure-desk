import type { KvsLike } from '../store/kvs';
import type { Case } from '../store/types';
import type { makeGuards } from '../guarded';
import { computeDeadline, daysLeft } from '../engine/deadline';
import { CaseBeingDeleted, getActiveCase, listCases } from '../store/cases';
import { listItems } from '../store/items';
import { listHoldEvents } from '../store/holdEvents';
import { listSearchRuns } from '../store/searchRuns';

/**
 * MCP tools: metadata only, for an external AI assistant.
 *
 * NEVER returned: case titles, subject fields, page titles, space keys or names, item text, quotes,
 * proposals, queries or CQL, notes, reviewer or requester names, account ids. Only case ids, regime,
 * status, dates, day counts and aggregate counts. Every output field is built here from an explicit
 * allow-list (no spreading of stored records), so a new field on a record cannot leak by accident.
 * Every tool runs behind guardedAction (requireCaseTeam on requestContext.principal.accountId).
 */
export const MCP_TOOL_KEYS = ['list-cases', 'get-case-status', 'get-search-log-summary'] as const;
export type McpToolKey = (typeof MCP_TOOL_KEYS)[number];

type GuardedAction = ReturnType<typeof makeGuards>['guardedAction'];
export interface McpDeps { guardedAction: GuardedAction; kvs: KvsLike; now?: () => string }
export type McpHandler = (payload: Record<string, unknown>, requestContext: { principal?: { accountId?: string } }) => Promise<Record<string, unknown>>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CASES = 50;

export function makeMcpTools(deps: McpDeps): Record<McpToolKey, McpHandler> {
  const { kvs } = deps;
  const today = () => (deps.now ?? (() => new Date().toISOString()))().slice(0, 10);

  async function summary(c: Case): Promise<Record<string, unknown>> {
    const d = computeDeadline({ regime: c.regime, receivedOn: c.receivedOn, pauses: c.pauses, extended: c.extended });
    const items = await listItems(kvs, c.id);
    const holds = await listHoldEvents(kvs, c.id);
    return {
      caseId: c.id,
      regime: c.regime,
      status: c.status,
      receivedOn: c.receivedOn,
      dueOn: d.dueOn,
      finalDueOn: d.finalDueOn,
      daysLeft: d.dueOn === '' ? null : daysLeft(d.dueOn, today()),
      clockStopped: d.dueOn === '',
      pausedDays: d.pausedDays,
      extended: c.extended,
      ...(c.closedOn ? { closedOn: c.closedOn } : {}),
      itemCounts: {
        total: items.length,
        unreviewed: items.filter((i) => i.decision === 'unreviewed').length,
        disclose: items.filter((i) => i.decision === 'disclose').length,
        withhold: items.filter((i) => i.decision === 'withhold').length,
      },
      holdAlertCount: holds.length,
    };
  }

  async function oneCase(payload: Record<string, unknown>): Promise<Case | { error: string }> {
    const raw = payload?.caseId;
    if (typeof raw !== 'string' || !ID.test(raw.trim())) return { error: 'Invalid case id.' };
    try {
      return (await getActiveCase(kvs, raw.trim())) ?? { error: 'Case not found.' };
    } catch (e) {
      if (e instanceof CaseBeingDeleted) return { error: 'Case not found.' };
      throw e;
    }
  }

  return {
    'list-cases': deps.guardedAction(async () => {
      const all = (await listCases(kvs)).sort((a, b) => a.id.localeCompare(b.id));
      const cases = await Promise.all(all.slice(0, MAX_CASES).map(summary));
      return { cases, ...(all.length > MAX_CASES ? { truncated: true } : {}) };
    }),
    'get-case-status': deps.guardedAction(async (payload: Record<string, unknown>) => {
      const c = await oneCase(payload);
      return 'error' in c && !('id' in c) ? c : summary(c as Case);
    }),
    'get-search-log-summary': deps.guardedAction(async (payload: Record<string, unknown>) => {
      const c = await oneCase(payload);
      if ('error' in c && !('id' in c)) return c;
      const id = (c as Case).id;
      const runs = await listSearchRuns(kvs, id);
      const last = runs[runs.length - 1];
      return {
        caseId: id,
        runCount: runs.length,
        lastRunAt: last?.at ?? null,
        queryCount: runs.reduce((n, r) => n + r.queries.length, 0),
        totalHits: runs.reduce((n, r) => n + r.queries.reduce((m, q) => m + q.hits, 0), 0),
        spacesSearched: last?.coverage.searchedSpaces.length ?? 0,
        spacesNotVisible: last?.coverage.gapSpaces.length ?? 0,
        spacesOutOfScope: last?.coverage.outOfScope.length ?? 0,
      };
    }),
  } as Record<McpToolKey, McpHandler>;
}
