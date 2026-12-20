import type { KvsLike } from '../store/kvs';
import type { Case } from '../store/types';
import { getActiveCase, updateCase } from '../store/cases';
import { addAudit } from '../store/audit';
import { getSettings } from '../store/settings';
import { packBuildInProgress } from './packService';

export type CloseRefusal = 'ALREADY_CLOSED' | 'PACK_BUILD_IN_PROGRESS';
export type CloseResult =
  | { closed: true; case: Case; retentionDays: number }
  | { closed: false; refused: CloseRefusal; message: string };

/**
 * Closes a case: status `closed`, `closedOn` = today (UTC ISO date). From then on the daily job deletes
 * the case's data after the retention period; the pack page stays in Confluence. Refused (typed, not
 * thrown) when already closed or while a pack build runs. Audited.
 */
export async function closeCase(caseId: string, who: string, deps: { kvs: KvsLike; now?: () => string; clock?: () => number }): Promise<CloseResult> {
  const { kvs } = deps;
  const c = await getActiveCase(kvs, caseId);
  if (!c) throw new Error('Case not found.');
  const retentionDays = (await getSettings(kvs)).retentionDays;
  if (c.status === 'closed') return { closed: false, refused: 'ALREADY_CLOSED', message: 'This case is already closed.' };
  if (await packBuildInProgress(kvs, caseId, (deps.clock ?? Date.now)())) {
    return { closed: false, refused: 'PACK_BUILD_IN_PROGRESS', message: 'A pack build is in progress. Wait for it to finish, then close the case.' };
  }
  const at = (deps.now ?? (() => new Date().toISOString()))();
  const next = await updateCase(kvs, caseId, { status: 'closed', closedOn: at.slice(0, 10) });
  await addAudit(kvs, { caseId, at, who, what: 'closed', before: c.status, after: { status: 'closed', closedOn: next.closedOn, retentionDays } });
  return { closed: true, case: next, retentionDays };
}
