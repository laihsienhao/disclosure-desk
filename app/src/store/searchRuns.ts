import type { KvsLike } from './kvs';
import type { SearchRun } from './types';
import { newId, safeId } from './keys';

export async function addSearchRun(kvs: KvsLike, run: Omit<SearchRun, 'id'> & { id?: string }): Promise<SearchRun> {
  const r: SearchRun = { ...run, id: safeId(run.id ?? newId(run.at), 'run id') };
  await kvs.set(`run:${safeId(r.caseId, 'case id')}:${r.id}`, r);
  return r;
}
export async function listSearchRuns(kvs: KvsLike, caseId: string): Promise<SearchRun[]> {
  return (await kvs.listByPrefix<SearchRun>(`run:${safeId(caseId, 'case id')}:`)).map((r) => r.value).sort((a, b) => a.id.localeCompare(b.id));
}
