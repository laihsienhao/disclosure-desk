import type { KvsLike } from './kvs';
import type { AuditEntry } from './types';
import { newId, safeId } from './keys';

/** Key is audit:<caseId>:<ts>-<seq> so same-millisecond entries never overwrite each other. */
export async function addAudit(kvs: KvsLike, e: AuditEntry): Promise<void> {
  await kvs.set(`audit:${safeId(e.caseId, 'case id')}:${newId(e.at)}`, e);
}
export async function listAudit(kvs: KvsLike, caseId: string): Promise<AuditEntry[]> {
  return (await kvs.listByPrefix<AuditEntry>(`audit:${safeId(caseId, 'case id')}:`))
    .sort((a, b) => a.key.localeCompare(b.key)).map((r) => r.value);
}
