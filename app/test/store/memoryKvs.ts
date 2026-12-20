import type { KvsLike } from '../../src/store/kvs';

export function memoryKvs(): KvsLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(k: string) { return data.has(k) ? (structuredClone(data.get(k)) as T) : undefined; },
    async set(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { data.delete(k); },
    async listByPrefix<T>(p: string) {
      return [...data.entries()].filter(([k]) => k.startsWith(p)).map(([key, v]) => ({ key, value: structuredClone(v) as T }));
    },
  };
}
