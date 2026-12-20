import type { KvsLike } from './kvs';
import type { HoldEvent } from './types';
import { newId, safeId } from './keys';

const holdKey = (caseId: string, id: string) => `hold:${safeId(caseId, 'case id')}:${safeId(id, 'hold id')}`;

/** Writes an event. With an explicit `id` the write is idempotent (same id = same key, overwritten). */
export async function addHoldEvent(kvs: KvsLike, ev: Omit<HoldEvent, 'id'> & { id?: string }): Promise<HoldEvent> {
  const e: HoldEvent = { ...ev, id: safeId(ev.id ?? newId(ev.at), 'hold id') };
  await kvs.set(holdKey(e.caseId, e.id), e);
  return e;
}
export const getHoldEvent = (kvs: KvsLike, caseId: string, id: string) => kvs.get<HoldEvent>(holdKey(caseId, id));
export const deleteHoldEvent = (kvs: KvsLike, caseId: string, id: string) => kvs.delete(holdKey(caseId, id));

const byTime = (a: HoldEvent, b: HoldEvent) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

/** All events of a case, oldest first (by `at`, then id). */
export async function listHoldEvents(kvs: KvsLike, caseId: string): Promise<HoldEvent[]> {
  return (await kvs.listByPrefix<HoldEvent>(`hold:${safeId(caseId, 'case id')}:`)).map((r) => r.value).sort(byTime);
}
/** Events of one item. Hold-service ids start with `<contentId>-`, so this is one prefix query. */
export async function listHoldEventsFor(kvs: KvsLike, caseId: string, contentId: string): Promise<HoldEvent[]> {
  return (await kvs.listByPrefix<HoldEvent>(`hold:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}-`)).map((r) => r.value).filter((e) => e.contentId === contentId).sort(byTime);
}
