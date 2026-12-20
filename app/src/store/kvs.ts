import { kvs, WhereConditions } from '@forge/kvs';

export interface KvsLike {
  get<T>(k: string): Promise<T | undefined>;
  set(k: string, v: unknown): Promise<void>;
  delete(k: string): Promise<void>;
  listByPrefix<T>(p: string): Promise<{ key: string; value: T }[]>;
}

/** Production adapter over @forge/kvs. Unit tests use an in-memory KvsLike instead. */
export const forgeKvs: KvsLike = {
  get: <T>(k: string) => kvs.get<T>(k),
  set: async (k, v) => { await kvs.set(k, v); },
  delete: (k) => kvs.delete(k),
  async listByPrefix<T>(p: string) {
    const out: { key: string; value: T }[] = [];
    let cursor: string | undefined;
    do {
      let q = kvs.query().where('key', WhereConditions.beginsWith(p)).limit(100);
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany<T>();
      for (const r of page.results) out.push({ key: r.key, value: r.value });
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  },
};
