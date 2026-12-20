import api, { assumeTrustedRoute } from '@forge/api';
import type { SampleApi } from './loader';

/**
 * Forge wiring for the sample loader (not unit tested; exercised on the demo site). Every call runs
 * asApp: the sample pages and comments are created by the app. Paths are built here from validated
 * values only (numeric ids, encoded titles and CQL), so they are passed as trusted routes.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const JSON_H = { Accept: 'application/json', 'Content-Type': 'application/json' };

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Obj> {
  const res = await api.asApp().requestConfluence(assumeTrustedRoute(path), { method, headers: JSON_H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (!res.ok) throw new Error(`Confluence returned HTTP ${res.status} for ${method} ${path.split('?')[0]}`);
  const j = await res.json();
  if (!isObj(j)) throw new Error('Unexpected Confluence response.');
  return j;
}
const numeric = (id: string) => { if (!/^\d+$/.test(id)) throw new Error('Invalid id.'); return id; };
const adfBody = (adf: unknown) => ({ representation: 'atlas_doc_format', value: JSON.stringify(adf) });
const firstId = (j: Obj): string | undefined => {
  const r = Array.isArray(j.results) ? j.results[0] : undefined;
  return isObj(r) && typeof r.id === 'string' ? r.id : undefined;
};

export const forgeSampleApi = (): SampleApi => ({
  async getSpace(spaceKey) {
    const id = firstId(await call('GET', `/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}&limit=1`));
    return id ? { id } : undefined;
  },
  async findPage(spaceId, title) {
    return firstId(await call('GET', `/wiki/api/v2/pages?space-id=${numeric(spaceId)}&title=${encodeURIComponent(title)}&status=current&limit=1`));
  },
  async createPage(p) {
    const j = await call('POST', '/wiki/api/v2/pages', { spaceId: numeric(p.spaceId), status: 'current', title: p.title, ...(p.parentId ? { parentId: numeric(p.parentId) } : {}), body: adfBody(p.adf) });
    if (typeof j.id !== 'string') throw new Error('Page was created but no id came back.');
    return { id: j.id };
  },
  async createFooterComment(c) {
    await call('POST', '/wiki/api/v2/footer-comments', { pageId: numeric(c.pageId), body: adfBody(c.adf) });
  },
  async searchIds(cql) {
    const out: string[] = [];
    let path: string | undefined = `/wiki/rest/api/search?cql=${encodeURIComponent(cql)}&limit=50`;
    for (let i = 0; i < 10 && path; i++) {
      const j = await call('GET', path);
      for (const r of Array.isArray(j.results) ? j.results : []) {
        const c = isObj(r) && isObj(r.content) ? r.content : undefined;
        if (c && typeof c.id === 'string') out.push(c.id);
      }
      const next: unknown = isObj(j._links) ? j._links.next : undefined;
      path = typeof next === 'string' && next.startsWith('/rest/api/search?') ? `/wiki${next}` : undefined;
    }
    return out;
  },
});
