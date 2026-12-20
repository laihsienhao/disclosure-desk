import type { KvsLike } from './kvs';
import type { Span } from '../engine/types';
import type { Item } from './types';
import { safeId, spansKey } from './keys';

/** ~55 bytes of JSON per span at most, so a 2,000-span chunk stays near 110 KB (KVS limit ~240 KiB). */
export const SPANS_PER_CHUNK = 2000;

const prefix = (caseId: string, contentId: string) => `spans:${safeId(caseId, 'case id')}:${safeId(contentId, 'content id')}:`;

/** Removes every span chunk of one item. */
export async function clearSpanChunks(kvs: KvsLike, caseId: string, contentId: string): Promise<void> {
  for (const r of await kvs.listByPrefix<unknown>(prefix(caseId, contentId))) await kvs.delete(r.key);
}

/** Replaces an item's span chunks; returns the chunk count to store as `item.spanChunks`. */
export async function writeSpanChunks(kvs: KvsLike, caseId: string, contentId: string, spans: Span[]): Promise<number> {
  await clearSpanChunks(kvs, caseId, contentId);
  const n = Math.max(1, Math.ceil(spans.length / SPANS_PER_CHUNK));
  for (let i = 0; i < n; i++) await kvs.set(spansKey(caseId, contentId, i), spans.slice(i * SPANS_PER_CHUNK, (i + 1) * SPANS_PER_CHUNK));
  return n;
}

/**
 * The full span list of an item: `item.spans` when stored inline, else its chunks.
 * Every reader of spans (review, pack) must use this, never `item.spans` directly.
 * Throws if a chunk is missing, so a partial list can never be used for redaction.
 */
export async function loadSpans(kvs: KvsLike, item: Item): Promise<Span[]> {
  if (!item.spanChunks) return item.spans;
  const out: Span[] = [];
  for (let i = 0; i < item.spanChunks; i++) {
    const part = await kvs.get<Span[]>(spansKey(item.caseId, item.contentId, i));
    if (!Array.isArray(part)) throw new Error(`span chunk ${i} missing for item ${item.contentId}`);
    out.push(...part);
  }
  return out;
}
