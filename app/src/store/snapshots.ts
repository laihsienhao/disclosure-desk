import type { KvsLike } from './kvs';
import type { AdfNode } from '../engine/types';
import { snapKey, snapMetaKey } from './keys';

/**
 * Snapshot format: the ADF JSON string split into string chunks under `snapKey(caseId, contentId, i)`,
 * i = 0..n-1. 60,000 UTF-16 units is at most 180 KB of UTF-8, well under the ~240 KiB KVS value limit.
 * After the LAST chunk, a completion marker `snapMetaKey(caseId, contentId)` = `{count, version}` is
 * written, so the pointer can be recovered from storage if an item write ever loses
 * `snapshotKeys`, and a half-written snapshot (no marker) is never trusted.
 */
export const SNAPSHOT_CHUNK_CHARS = 60_000;
export interface SnapshotMeta { count: number; version?: number }

export async function saveSnapshot(kvs: KvsLike, caseId: string, contentId: string, adf: AdfNode, version?: number): Promise<string[]> {
  await kvs.delete(snapMetaKey(caseId, contentId)); // a rewrite interrupted part-way must not look complete
  const s = JSON.stringify(adf);
  const keys: string[] = [];
  let i = 0;
  for (let pos = 0; pos < s.length || keys.length === 0; i++) {
    let end = Math.min(pos + SNAPSHOT_CHUNK_CHARS, s.length);
    const code = s.charCodeAt(end - 1);
    if (end < s.length && code >= 0xd800 && code <= 0xdbff) end--; // never split a surrogate pair
    const k = snapKey(caseId, contentId, i);
    await kvs.set(k, s.slice(pos, end));
    keys.push(k);
    pos = end;
  }
  const meta: SnapshotMeta = { count: keys.length, ...(version !== undefined ? { version } : {}) };
  await kvs.set(snapMetaKey(caseId, contentId), meta);
  return keys;
}

/**
 * The snapshot's chunk keys, recovered from storage: only if the completion marker exists, every
 * chunk it counts is present, and (when given) its version equals `expectVersion`. Else undefined.
 * For the pack build and the hold's pointer recovery.
 */
export async function loadSnapshotKeys(kvs: KvsLike, caseId: string, contentId: string, expectVersion?: number): Promise<string[] | undefined> {
  const meta = await kvs.get<SnapshotMeta>(snapMetaKey(caseId, contentId));
  if (!meta || !Number.isInteger(meta.count) || meta.count < 1) return undefined;
  if (expectVersion !== undefined && meta.version !== undefined && meta.version !== expectVersion) return undefined;
  const keys = Array.from({ length: meta.count }, (_, i) => snapKey(caseId, contentId, i));
  for (const k of keys) if (typeof (await kvs.get<string>(k)) !== 'string') return undefined;
  return keys;
}

export async function loadSnapshot(kvs: KvsLike, keys: string[]): Promise<AdfNode | undefined> {
  const parts: string[] = [];
  for (const k of keys) {
    const p = await kvs.get<string>(k);
    if (typeof p !== 'string') return undefined;
    parts.push(p);
  }
  return JSON.parse(parts.join('')) as AdfNode;
}
