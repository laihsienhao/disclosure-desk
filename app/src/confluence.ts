import type { AdfNode } from './engine/types';
import type { Item } from './store/types';
import { ConfluenceError, PurgeFailed, ShapeError, type ConfluenceWriteApi, type RestrictionSet, type ContentRef, type HitPerson, type PageInfo, type SearchHit } from './confluenceApi';

/**
 * Thin REST layer over endpoints checked against a live Confluence site. Pure: it takes two
 * requesters (asUser for all content reads, asApp ONLY for the all-spaces list), so it is unit
 * tested offline. Forge wiring is in confluenceForge.ts. Every path segment taken from data is
 * validated or encoded here, because the Forge wiring passes the path as a trusted route.
 */
export interface RequestInit { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; /** JSON text */ body?: string }
export type Requester = (path: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const SEARCH_LIMIT = 50;
const EXPAND = 'expand=content.version,content.space,content.history';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function numericId(id: string): string {
  if (!/^\d+$/.test(id)) throw new ShapeError(`invalid content id: ${JSON.stringify(id)}`);
  return id;
}

async function getJson(req: Requester, path: string): Promise<Obj> {
  const res = await req(path);
  if (!res.ok) throw new ConfluenceError(res.status, `Confluence returned HTTP ${res.status}`);
  const body = await res.json();
  if (!isObj(body)) throw new ShapeError('response is not a JSON object');
  return body;
}

/** v2 `_links.next` includes `/wiki`; v1's is relative to `/wiki`. Only same-prefix paths are followed. */
function v2Next(body: Obj, prefix: string): string | undefined {
  const next = isObj(body._links) ? str(body._links.next) : undefined;
  if (!next) return undefined;
  if (!next.startsWith(prefix)) throw new ShapeError(`unexpected next link: ${next}`);
  return next;
}

function person(u: unknown): HitPerson | undefined {
  if (!isObj(u)) return undefined;
  const displayName = str(u.displayName) ?? str(u.publicName);
  if (!displayName) return undefined;
  const accountId = str(u.accountId);
  return accountId ? { accountId, displayName } : { displayName };
}

const TYPES = new Set<Item['type']>(['page', 'blogpost', 'comment']);

export function parseSearchResult(r: unknown): SearchHit | undefined {
  if (!isObj(r) || !isObj(r.content)) return undefined;
  const c = r.content;
  const id = str(c.id);
  const type = str(c.type) as Item['type'] | undefined;
  if (!id || !type || !TYPES.has(type)) return undefined;
  // Never drop a hit for a missing space: fall back to resultGlobalContainer ("/spaces/KEY"), else ''.
  const display = isObj(r.resultGlobalContainer) ? str(r.resultGlobalContainer.displayUrl) : undefined;
  const spaceKey = (isObj(c.space) ? str(c.space.key) : undefined) ?? (display ? /\/spaces\/([^/?#]+)/.exec(display)?.[1] : undefined) ?? '';
  const hit: SearchHit = { contentId: id, type, spaceKey, title: str(c.title) ?? str(r.title) ?? '' };
  if (type === 'comment') {
    const loc = isObj(c.extensions) ? str(c.extensions.location) : undefined;
    if (loc === 'footer' || loc === 'inline') hit.location = loc;
    // For comments `_expandable.container` is "/rest/api/content/<parentId>"; for pages it points at the space.
    const container = isObj(c._expandable) ? str(c._expandable.container) : undefined;
    const m = container ? /\/content\/(\d+)$/.exec(container) : null;
    if (m) hit.parentId = m[1];
  }
  const version = isObj(c.version) ? num(c.version.number) : undefined;
  if (version !== undefined) hit.version = version;
  const createdAt = isObj(c.history) ? str(c.history.createdDate) : undefined;
  if (createdAt) hit.createdAt = createdAt;
  const people: HitPerson[] = [];
  for (const p of [isObj(c.history) ? person(c.history.createdBy) : undefined, isObj(c.version) ? person(c.version.by) : undefined]) {
    if (p && !people.some((q) => q.accountId === p.accountId && q.displayName === p.displayName)) people.push(p);
  }
  if (people.length) hit.people = people;
  return hit;
}

function v2Base(ref: ContentRef): string {
  const id = numericId(ref.contentId);
  switch (ref.type) {
    case 'page': return `/wiki/api/v2/pages/${id}`;
    case 'blogpost': return `/wiki/api/v2/blogposts/${id}`;
    // Inline comments: endpoint mirrors footer comments but is UNVERIFIED live; shape is checked strictly.
    case 'comment': return ref.location === 'inline' ? `/wiki/api/v2/inline-comments/${id}` : `/wiki/api/v2/footer-comments/${id}`;
  }
}

/** A write (POST/PUT/DELETE) with a JSON body; throws ConfluenceError on a non-2xx status. */
async function send(req: Requester, path: string, method: RequestInit['method'], body?: unknown): Promise<{ json(): Promise<unknown> }> {
  const res = await req(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!res.ok) throw new ConfluenceError(res.status, `Confluence returned HTTP ${res.status}`);
  return res;
}

/** v2 page JSON -> PageInfo. `_links.base` + `_links.webui` give the absolute URL. */
function pageInfo(body: unknown, what: string): PageInfo {
  if (!isObj(body)) throw new ShapeError(`${what}: response is not a JSON object`);
  const id = str(body.id);
  const title = str(body.title);
  const version = isObj(body.version) ? num(body.version.number) : undefined;
  if (!id || !/^\d+$/.test(id) || title === undefined || version === undefined) throw new ShapeError(`${what}: id, title or version.number missing`);
  const links = isObj(body._links) ? body._links : {};
  const base = str(links.base);
  const webui = str(links.webui);
  return { id, title, version, ...(base ? { base } : {}), ...(base && webui ? { url: base + webui } : {}) };
}

const adfBody = (adf: AdfNode) => ({ representation: 'atlas_doc_format', value: JSON.stringify(adf) });

async function listSpaces(req: Requester): Promise<string[]> {
  return (await listSpaceOptions(req)).map((s) => s.key);
}

async function listSpaceOptions(req: Requester): Promise<{ key: string; name: string }[]> {
  const keys: { key: string; name: string }[] = [];
  let path: string | undefined = '/wiki/api/v2/spaces?limit=250';
  for (let pages = 0; path && pages < 1000; pages++) {
    const body = await getJson(req, path);
    if (!Array.isArray(body.results)) throw new ShapeError('spaces: results missing');
    for (const s of body.results) { const k = isObj(s) ? str(s.key) : undefined; if (k) keys.push({ key: k, name: (isObj(s) ? str(s.name) : undefined) ?? k }); }
    path = v2Next(body, '/wiki/api/v2/spaces?');
  }
  return keys;
}

export function makeConfluenceApi(r: { user: Requester; app: Requester }): ConfluenceWriteApi {
  return {
    async search(cql, cursor) {
      let path: string;
      if (cursor === undefined) path = `/wiki/rest/api/search?cql=${encodeURIComponent(cql)}&limit=${SEARCH_LIMIT}&${EXPAND}`;
      // The next link may not carry `expand`; re-add it so later pages keep version/space/history.
      else if (cursor.startsWith('/rest/api/search?')) path = `/wiki${cursor}${/[?&]expand=/.test(cursor) ? '' : `&${EXPAND}`}`;
      else throw new ShapeError(`unexpected search cursor: ${cursor}`);
      const body = await getJson(r.user, path);
      if (!Array.isArray(body.results)) throw new ShapeError('search: results missing');
      const results = body.results.map(parseSearchResult).filter((h): h is SearchHit => h !== undefined);
      const next = isObj(body._links) ? str(body._links.next) : undefined;
      return { results, next: next || undefined };
    },

    async getBody(ref, version) {
      const v = version === undefined ? '' : `&version=${Math.trunc(version)}`;
      const body = await getJson(r.user, `${v2Base(ref)}?body-format=atlas_doc_format${v}`);
      const value = isObj(body.body) && isObj(body.body.atlas_doc_format) ? str(body.body.atlas_doc_format.value) : undefined;
      const n = isObj(body.version) ? num(body.version.number) : undefined;
      if (value === undefined || n === undefined) throw new ShapeError(`${ref.type}${ref.location ? `/${ref.location}` : ''} ${ref.contentId}: body.atlas_doc_format.value or version.number missing`);
      // An endpoint that ignored ?version= would silently hand us post-request text: refuse it.
      if (version !== undefined && n !== Math.trunc(version)) throw new ShapeError(`${ref.contentId}: asked for version ${Math.trunc(version)}, got ${n}`);
      let adf: unknown;
      try { adf = JSON.parse(value); } catch { throw new ShapeError(`${ref.contentId}: ADF value is not JSON`); }
      if (!isObj(adf) || typeof adf.type !== 'string') throw new ShapeError(`${ref.contentId}: ADF has no type`);
      const status = str(body.status);
      const when = isObj(body.version) ? str(body.version.createdAt) : undefined;
      return { adf: adf as unknown as AdfNode, version: n, ...(status ? { status } : {}), ...(when ? { when } : {}) };
    },

    async versionsAt(ref) {
      const base = v2Base(ref);
      const out: { number: number; when: string }[] = [];
      let path: string | undefined = `${base}/versions?limit=50`;
      for (let pages = 0; path && pages < 1000; pages++) {
        const body = await getJson(r.user, path);
        if (!Array.isArray(body.results)) throw new ShapeError(`${ref.contentId}: versions results missing`);
        for (const v of body.results) {
          const n = isObj(v) ? num(v.number) : undefined;
          const when = isObj(v) ? str(v.createdAt) : undefined;
          if (n === undefined || !when) throw new ShapeError(`${ref.contentId}: version without number or createdAt`);
          out.push({ number: n, when });
        }
        path = v2Next(body, `${base}/versions?`);
      }
      return out;
    },

    async canRead(ref) {
      const res = await r.user(`${v2Base(ref)}/versions?limit=1`);
      if (res.ok) return 'ok';
      if (res.status === 404) return 'notFound';
      if (res.status === 401 || res.status === 403) return 'forbidden';
      throw new ConfluenceError(res.status, `Confluence returned HTTP ${res.status}`);
    },

    listSpacesAsUser: () => listSpaces(r.user),
    listSpaceOptionsAsUser: () => listSpaceOptions(r.user),
    listSpacesAsApp: () => listSpaces(r.app),

    // ---------- pack writes (asUser only) ----------
    async getSpace(spaceKey) {
      if (!/^[A-Za-z0-9~_-]+$/.test(spaceKey)) throw new ShapeError(`invalid space key: ${JSON.stringify(spaceKey)}`);
      const body = await getJson(r.user, `/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}&limit=1`);
      if (!Array.isArray(body.results)) throw new ShapeError('spaces: results missing');
      const s = body.results.find((x) => isObj(x) && x.key === spaceKey);
      const id = isObj(s) ? (str(s.id) ?? (num(s.id) !== undefined ? String(s.id) : undefined)) : undefined;
      if (!id) return undefined;
      const base = isObj(body._links) ? str(body._links.base) : undefined;
      return { id, ...(base ? { base } : {}) };
    },

    async userName(accountId) {
      try {
        const body = await getJson(r.user, `/wiki/rest/api/user?accountId=${encodeURIComponent(accountId)}`);
        return str(body.displayName) ?? str(body.publicName);
      } catch { return undefined; }
    },

    async findPage(spaceId, title) {
      const body = await getJson(r.user, `/wiki/api/v2/pages?space-id=${numericId(spaceId)}&title=${encodeURIComponent(title)}&status=current&limit=5`);
      if (!Array.isArray(body.results)) throw new ShapeError('pages: results missing');
      const hit = body.results.find((x) => isObj(x) && x.title === title && str(x.id));
      return isObj(hit) ? str(hit.id) : undefined;
    },

    async getPage(id) {
      return pageInfo(await getJson(r.user, `/wiki/api/v2/pages/${numericId(id)}`), `page ${id}`);
    },

    async createPage(p) {
      const res = await send(r.user, '/wiki/api/v2/pages', 'POST', {
        spaceId: numericId(p.spaceId), status: 'current', title: p.title, ...(p.parentId ? { parentId: numericId(p.parentId) } : {}), body: adfBody(p.adf),
      });
      return pageInfo(await res.json(), 'create page');
    },

    async updatePage(p) {
      const id = numericId(p.id);
      const res = await send(r.user, `/wiki/api/v2/pages/${id}`, 'PUT', {
        id, status: 'current', title: p.title, body: adfBody(p.adf), version: { number: p.version, message: 'Disclosure pack rebuilt' },
      });
      return pageInfo(await res.json(), `update page ${id}`);
    },

    async setRestrictions(id, who) {
      if (!who.userIds.length) throw new Error('setRestrictions: the caller must be in the user list');
      const restrictions = { user: who.userIds.map((accountId) => ({ type: 'known', accountId })), group: who.groupIds.map((gid) => ({ type: 'group', id: gid })) };
      await send(r.user, `/wiki/rest/api/content/${numericId(id)}/restriction`, 'PUT', [
        { operation: 'read', restrictions }, { operation: 'update', restrictions },
      ]);
    },

    async getRestrictions(id) {
      const body = await getJson(r.user, `/wiki/rest/api/content/${numericId(id)}/restriction/byOperation`);
      const op = (name: 'read' | 'update'): RestrictionSet => {
        const o = body[name];
        const rs = isObj(o) ? o.restrictions : undefined;
        const users = isObj(rs) && isObj(rs.user) ? rs.user.results : undefined;
        const groups = isObj(rs) && isObj(rs.group) ? rs.group.results : undefined;
        if (!Array.isArray(users) || !Array.isArray(groups)) throw new ShapeError(`restrictions of ${id}: ${name}.restrictions.user/group.results missing`);
        return {
          userIds: users.flatMap((u) => (isObj(u) && str(u.accountId) ? [str(u.accountId)!] : [])),
          groupIds: groups.flatMap((g) => (isObj(g) && str(g.id) ? [str(g.id)!] : [])),
        };
      };
      return { read: op('read'), update: op('update') };
    },

    async deletePage(id) {
      const n = numericId(id);
      await send(r.user, `/wiki/api/v2/pages/${n}`, 'DELETE');
      try { await send(r.user, `/wiki/api/v2/pages/${n}?purge=true`, 'DELETE'); } catch (e) {
        throw new PurgeFailed(n, e instanceof ConfluenceError ? e.status : 0);
      }
    },
  };
}
