import type { ConfluenceApi } from '../confluenceApi';
import type { KvsLike } from '../store/kvs';
import type { Case } from '../store/types';
import { deleteCaseData, listCasesIncludingDeleting } from '../store/cases';
import { getSettings, DEFAULT_SETTINGS } from '../store/settings';
import { addAudit } from '../store/audit';
import { newId } from '../store/keys';
import { checkDriftPage } from '../services/hold';

/**
 * The daily scheduled job. Three jobs, all bounded and none allowed to throw:
 *  1. Retention: a closed case is deleted once `today` is MORE than `retentionDays` after `closedOn`
 *     (closed 2026-11-01, 30 days: kept on 2026-12-01, deleted on 2026-12-02). Open cases are never
 *     deleted. The pack page in Confluence is never touched: it is the controller's record of disclosure.
 *  2. Resume: a case already flagged `deleting` (an interrupted earlier run) is finished, whatever its status.
 *  3. Drift: for cases that are not closed, the pinned items are checked asApp. Only a
 *     POSITIVE read persists anything (page readable and `trashed`, or a newer version). An asApp 404/403 is
 *     only counted: a page restricted from the app answers the same way. `missing` stays trigger-only.
 * One time budget covers the whole run; deletion is resumable and drift progress is saved after every page.
 * Logs and audit entries carry case ids and counts only, never names or titles.
 */
export interface RetentionDeps {
  kvs: KvsLike;
  /** Must read as the app (forgeConfluenceAsApp): the drift check persists what the APP sees. */
  api: ConfluenceApi;
  now?: () => string;
  /** Monotonic milliseconds (Date.now). Injected by tests. */
  clock?: () => number;
  /** ONE budget for the whole run (deletion + drift), from its start. The function limit is ~25 s. */
  budgetMs?: number;
  /** Deletion stops here (from the run start) so the drift check always gets the rest of the budget. */
  deleteBudgetMs?: number;
}

export const RUN_BUDGET_MS = 18_000;
export const DELETE_BUDGET_MS = 12_000;
const DRIFT_ITEMS_PER_PAGE = 10;
const DRIFT_STATE_KEY = 'retention:drift';
const LOG_PREFIX = 'retlog:';
const LOG_KEEP = 200;
const SAMPLE_LATEST = 'sample:latest';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;

/** True when `today` (ISO date) is after closedOn + retentionDays. Any bad date: never due. */
export function retentionDue(closedOn: string | undefined, retentionDays: number, today: string): boolean {
  if (!closedOn || !ISO_DATE.test(closedOn) || !ISO_DATE.test(today)) return false;
  const c = Date.parse(closedOn);
  const t = Date.parse(today);
  if (Number.isNaN(c) || Number.isNaN(t)) return false;
  return t - c > retentionDays * DAY;
}

export interface RetentionResult {
  deleted: string[];
  /** Cases whose deletion was left for the next run (time budget). */
  postponed: string[];
  errors: number;
  drift: { casesChecked: number; pagesChecked: number; events: number; complete: boolean; /** items the app could not read (404/403): nothing is persisted for them, because restricted-from-the-app looks the same as deleted */ unreadable: number };
}

const errName = (e: unknown) => (e instanceof Error ? e.name : 'error');

async function logEntry(deps: RetentionDeps, entry: Record<string, unknown>): Promise<void> {
  const at = (deps.now ?? (() => new Date().toISOString()))();
  await deps.kvs.set(`${LOG_PREFIX}${newId(at)}`, { at, ...entry });
}
async function pruneLog(kvs: KvsLike): Promise<void> {
  const all = (await kvs.listByPrefix<unknown>(LOG_PREFIX)).map((r) => r.key).sort();
  for (const k of all.slice(0, Math.max(0, all.length - LOG_KEEP))) await kvs.delete(k);
}

export async function runRetention(today: string, deps: RetentionDeps): Promise<RetentionResult> {
  const { kvs } = deps;
  const clock = deps.clock ?? Date.now;
  const result: RetentionResult = { deleted: [], postponed: [], errors: 0, drift: { casesChecked: 0, pagesChecked: 0, events: 0, complete: true, unreadable: 0 } };
  const t0 = clock();

  // ---------- 1 + 2. retention and resume ----------
  let cases: Case[] = [];
  let listed = false;
  const budget = deps.budgetMs ?? RUN_BUDGET_MS;
  try {
    const raw = (await getSettings(kvs)).retentionDays;
    const retentionDays = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_SETTINGS.retentionDays;
    cases = (await listCasesIncludingDeleting(kvs)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    listed = true;
    const due = cases.filter((c) => c.deleting || (c.status === 'closed' && retentionDue(c.closedOn, retentionDays, today)));
    for (const c of due) {
      const expired = () => clock() - t0 > Math.min(deps.deleteBudgetMs ?? DELETE_BUDGET_MS, budget);
      if (expired()) { result.postponed.push(c.id); continue; }
      try {
        const r = await deleteCaseData(kvs, c.id, { expired });
        if (!r.done) { result.postponed.push(c.id); continue; } // stays `deleting`; the next run carries on
        const keys = r.removed;
        result.deleted.push(c.id);
        const latest = await kvs.get<{ caseId?: string }>(SAMPLE_LATEST);
        if (latest?.caseId === c.id) await kvs.delete(SAMPLE_LATEST);
        await logEntry(deps, { what: 'retention-deleted', caseId: c.id, keys, resumed: !!c.deleting });
        console.log(`retention: deleted case ${c.id} (${keys} keys)`);
      } catch (e) {
        result.errors++;
        console.error(`retention: deleting case ${c.id} failed (${errName(e)}); the next run resumes it`);
      }
    }
    await pruneLog(kvs);
  } catch (e) {
    result.errors++;
    console.error(`retention: could not list or delete cases (${errName(e)})`);
  }

  // ---------- 3. drift check, asApp ----------
  const deleted = new Set(result.deleted);
  try {
    if (listed) await driftPhase(t0, budget, cases.filter((c) => c.status !== 'closed' && !c.deleting && !deleted.has(c.id)), deps, result);
  } catch (e) {
    result.errors++;
    result.drift.complete = false;
    console.error(`retention: drift check stopped (${errName(e)})`);
  }
  if (result.drift.unreadable) {
    try { await logEntry(deps, { what: 'drift-not-checkable-by-app', items: result.drift.unreadable }); } catch { /* counts only; losing one is harmless */ }
  }
  if (result.postponed.length) console.log(`retention: ${result.postponed.length} deletion(s) postponed to the next run`);
  return result;
}

/** Where the next run starts: at `caseId` (with `cursor` inside it), or just after it when `after`. Saved after every page. */
interface DriftState { caseId: string; cursor?: string; after?: boolean }

/**
 * Round-robin over the open cases, in id order, resuming where the last run stopped. One bounded page
 * (10 items, 5 reads at a time) per step; the budget is checked before every page, so a run costs at
 * most the budget plus one page. A case that errors is skipped (it is retried on the next pass).
 */
async function driftPhase(start: number, budget: number, open: Case[], deps: RetentionDeps, result: RetentionResult): Promise<void> {
  const { kvs } = deps;
  const clock = deps.clock ?? Date.now;
  const saved = await kvs.get<DriftState>(DRIFT_STATE_KEY);
  let from = saved ? open.findIndex((c) => (saved.after ? c.id > saved.caseId : c.id >= saved.caseId)) : 0;
  if (from < 0) from = 0;
  const hold = { kvs, api: deps.api, ...(deps.now ? { now: deps.now } : {}) };

  for (let i = from; i < open.length; i++) {
    const c = open[i]!;
    let cursor = saved && i === from && saved.caseId === c.id ? saved.cursor : undefined;
    let events = 0;
    let budgetHit = false;
    try {
      for (;;) {
        if (clock() - start > budget) {
          budgetHit = true; // the state saved after the last page is where the next run resumes
          break;
        }
        const page = await checkDriftPage(c.id, hold, { reader: 'app', max: DRIFT_ITEMS_PER_PAGE, ...(cursor !== undefined ? { cursor } : {}) });
        events += page.events.length;
        result.drift.unreadable += page.appUnreadable ?? 0;
        result.drift.pagesChecked++;
        const state: DriftState = page.next === undefined ? { caseId: c.id, after: true } : { caseId: c.id, cursor: page.next };
        await kvs.set(DRIFT_STATE_KEY, state);
        if (page.next === undefined) break;
        cursor = page.next;
      }
      if (!budgetHit) result.drift.casesChecked++;
    } catch (e) {
      result.errors++;
      console.error(`retention: drift check of case ${c.id} failed (${errName(e)})`);
    }
    result.drift.events += events;
    if (events) {
      try { await auditDrift(deps, c.id, events); } catch { result.errors++; }
    }
    if (budgetHit) { result.drift.complete = false; return; }
  }
  await kvs.delete(DRIFT_STATE_KEY); // a whole pass is done: the next run starts again from the first case
}

const auditDrift = (deps: RetentionDeps, caseId: string, events: number) =>
  addAudit(deps.kvs, { caseId, at: (deps.now ?? (() => new Date().toISOString()))(), who: 'system', what: 'drift-check', after: { events } });
