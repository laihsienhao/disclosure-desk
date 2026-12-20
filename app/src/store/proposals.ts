import type { KvsLike } from './kvs';
import type { Proposal } from './types';
import { newId, safeId } from './keys';

const key = (caseId: string, id: string) => `prop:${safeId(caseId, 'case id')}:${safeId(id, 'proposal id')}`;

/** Proposals are always stored as pending; only a reviewer accepts them. */
export async function addProposal(kvs: KvsLike, p: Omit<Proposal, 'id' | 'status'> & { id?: string }): Promise<Proposal> {
  const prop: Proposal = { ...p, id: p.id ?? newId(p.at), status: 'pending' };
  await kvs.set(key(prop.caseId, prop.id), prop);
  return prop;
}
export async function listProposals(kvs: KvsLike, caseId: string): Promise<Proposal[]> {
  return (await kvs.listByPrefix<Proposal>(`prop:${safeId(caseId, 'case id')}:`)).map((r) => r.value).sort((a, b) => a.id.localeCompare(b.id));
}
export async function setProposalStatus(kvs: KvsLike, caseId: string, id: string, status: Proposal['status']): Promise<Proposal> {
  const cur = await kvs.get<Proposal>(key(caseId, id));
  if (!cur) throw new Error(`proposal not found: ${id}`);
  const next = { ...cur, status };
  await kvs.set(key(caseId, id), next);
  return next;
}
