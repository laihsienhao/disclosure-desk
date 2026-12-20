import { describe, it, expect } from 'vitest';
import { makeConfluenceApi, type Requester } from '../src/confluence';
import { ConfluenceError, PurgeFailed, ShapeError } from '../src/confluenceApi';

function requester(routes: Record<string, unknown | { status: number }>) {
  const calls: string[] = [];
  const r: Requester = async (path) => {
    calls.push(path);
    if (!(path in routes)) return { ok: false, status: 404, json: async () => ({}) };
    const body = routes[path];
    if (body && typeof body === 'object' && 'status' in body && typeof (body as { status: unknown }).status === 'number') {
      return { ok: false, status: (body as { status: number }).status, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return { r, calls };
}

const EXPAND = 'expand=content.version,content.space,content.history';
const cql = 'text ~ "\\"Jordan Rivers\\"" AND type in (page, blogpost, comment)';
const searchPath = `/wiki/rest/api/search?cql=${encodeURIComponent(cql)}&limit=50&${EXPAND}`;

const pageResult = {
  content: {
    id: '4325377', type: 'page', status: 'current', title: 'Subject page',
    space: { id: 4063512, key: 'MFS', name: 'My first space' },
    history: { createdBy: { accountId: 'acc-a', displayName: 'Sam Patel' }, createdDate: '2026-11-01T09:00:00.000Z' },
    version: { by: { accountId: 'acc-b', displayName: 'Priya Shah' }, when: '2026-12-02T09:00:00.000Z', number: 4 },
    _expandable: { container: '/rest/api/space/MFS' },
  },
};
const commentResult = {
  content: {
    id: '4423681', type: 'comment', status: 'current', title: 'Re: Subject page',
    space: { id: 4063512, key: 'MFS' },
    history: { createdBy: { accountId: 'acc-a', displayName: 'Sam Patel' }, createdDate: '2026-12-14T09:42:43.587Z' },
    version: { by: { accountId: 'acc-a' }, when: '2026-12-14T09:44:18.336Z', number: 3 },
    extensions: { location: 'footer' },
    _expandable: { container: '/rest/api/content/4325377' },
  },
};

describe('search', () => {
  it('requests v1 search with the verified expand, asUser, and parses hits', async () => {
    const user = requester({ [searchPath]: { results: [pageResult, commentResult, { content: { id: '9', type: 'attachment', space: { key: 'X' } } }, { title: 'no content' }], _links: { next: '/rest/api/search?next=true&cursor=abc&limit=50' } } });
    const app = requester({});
    const api = makeConfluenceApi({ user: user.r, app: app.r });
    const page = await api.search(cql);
    expect(user.calls).toEqual([searchPath]);
    expect(app.calls).toEqual([]);
    expect(page.next).toBe('/rest/api/search?next=true&cursor=abc&limit=50');
    expect(page.results).toEqual([
      { contentId: '4325377', type: 'page', spaceKey: 'MFS', title: 'Subject page', version: 4, createdAt: '2026-11-01T09:00:00.000Z',
        people: [{ accountId: 'acc-a', displayName: 'Sam Patel' }, { accountId: 'acc-b', displayName: 'Priya Shah' }] },
      { contentId: '4423681', type: 'comment', spaceKey: 'MFS', title: 'Re: Subject page', location: 'footer', parentId: '4325377', version: 3, createdAt: '2026-12-14T09:42:43.587Z',
        people: [{ accountId: 'acc-a', displayName: 'Sam Patel' }] },
    ]);
  });

  it('follows a cursor relative to /wiki and rejects foreign cursors', async () => {
    const next = '/rest/api/search?next=true&cursor=abc&limit=50';
    const user = requester({ [`/wiki${next}&${EXPAND}`]: { results: [{ content: { id: '7', type: 'page', title: 'T' }, resultGlobalContainer: { displayUrl: '/spaces/HR' } }], _links: {} } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.search(cql, next)).toEqual({ results: [{ contentId: '7', type: 'page', spaceKey: 'HR', title: 'T' }], next: undefined });
    await expect(api.search(cql, '/rest/api/content/1/restriction')).rejects.toThrow(ShapeError);
    await expect(api.search(cql, 'https://evil.example.com/rest/api/search?x')).rejects.toThrow(ShapeError);
  });

  it('throws ConfluenceError on a failed call', async () => {
    const user = requester({ [searchPath]: { status: 400 } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    await expect(api.search(cql)).rejects.toBeInstanceOf(ConfluenceError);
  });
});

describe('getBody', () => {
  const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v1' }] }] };
  const ok = (n: number) => ({ id: '1', version: { number: n }, body: { atlas_doc_format: { value: JSON.stringify(adf), representation: 'atlas_doc_format' } } });

  it.each([
    [{ contentId: '1', type: 'page' as const }, '/wiki/api/v2/pages/1'],
    [{ contentId: '1', type: 'blogpost' as const }, '/wiki/api/v2/blogposts/1'],
    [{ contentId: '1', type: 'comment' as const, location: 'footer' as const }, '/wiki/api/v2/footer-comments/1'],
    [{ contentId: '1', type: 'comment' as const, location: 'inline' as const }, '/wiki/api/v2/inline-comments/1'],
  ])('uses the v2 endpoint for %o and parses the ADF string', async (ref, base) => {
    const user = requester({ [`${base}?body-format=atlas_doc_format&version=2`]: ok(2) });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.getBody(ref, 2)).toEqual({ adf, version: 2 });
  });

  it('throws ShapeError when the returned version differs from the one requested', async () => {
    const user = requester({ '/wiki/api/v2/footer-comments/1?body-format=atlas_doc_format&version=2': ok(3) });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    await expect(api.getBody({ contentId: '1', type: 'comment', location: 'footer' }, 2)).rejects.toBeInstanceOf(ShapeError);
  });

  it('omits version for the current body', async () => {
    const user = requester({ '/wiki/api/v2/pages/1?body-format=atlas_doc_format': ok(5) });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect((await api.getBody({ contentId: '1', type: 'page' })).version).toBe(5);
  });
  it('passes the content status through when present (hold: trashed detection)', async () => {
    const user = requester({ '/wiki/api/v2/pages/1?body-format=atlas_doc_format': { ...ok(5), status: 'trashed' } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect((await api.getBody({ contentId: '1', type: 'page' })).status).toBe('trashed');
  });

  it('throws ShapeError for an unexpected shape, and refuses non-numeric ids', async () => {
    const user = requester({
      '/wiki/api/v2/inline-comments/1?body-format=atlas_doc_format&version=1': { id: '1', version: { number: 1 }, body: { storage: { value: '<p/>' } } },
      '/wiki/api/v2/pages/2?body-format=atlas_doc_format&version=1': { version: { number: 1 }, body: { atlas_doc_format: { value: 'not json' } } },
    });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    await expect(api.getBody({ contentId: '1', type: 'comment', location: 'inline' }, 1)).rejects.toBeInstanceOf(ShapeError);
    await expect(api.getBody({ contentId: '2', type: 'page' }, 1)).rejects.toBeInstanceOf(ShapeError);
    await expect(api.getBody({ contentId: '../x', type: 'page' }, 1)).rejects.toBeInstanceOf(ShapeError);
  });
});

describe('versionsAt', () => {
  it('pages through v2 /versions and maps createdAt', async () => {
    const user = requester({
      '/wiki/api/v2/pages/1/versions?limit=50': { results: [{ number: 3, createdAt: '2026-12-03T00:00:00.000Z' }, { number: 2, createdAt: '2026-12-02T00:00:00.000Z' }], _links: { next: '/wiki/api/v2/pages/1/versions?cursor=xyz&limit=50' } },
      '/wiki/api/v2/pages/1/versions?cursor=xyz&limit=50': { results: [{ number: 1, createdAt: '2026-12-01T00:00:00.000Z' }], _links: {} },
    });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.versionsAt({ contentId: '1', type: 'page' })).toEqual([
      { number: 3, when: '2026-12-03T00:00:00.000Z' }, { number: 2, when: '2026-12-02T00:00:00.000Z' }, { number: 1, when: '2026-12-01T00:00:00.000Z' },
    ]);
  });
  it('throws ShapeError when a version lacks number or createdAt', async () => {
    const user = requester({ '/wiki/api/v2/footer-comments/1/versions?limit=50': { results: [{ number: 1 }] } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    await expect(api.versionsAt({ contentId: '1', type: 'comment', location: 'footer' })).rejects.toBeInstanceOf(ShapeError);
  });
});

describe('canRead', () => {
  const ref = { contentId: '1', type: 'page' as const };
  it('is one limit=1 versions request and returns ok', async () => {
    const user = requester({ '/wiki/api/v2/pages/1/versions?limit=1': { results: [{ number: 3, createdAt: '2026-12-03T00:00:00.000Z' }], _links: { next: '/wiki/api/v2/pages/1/versions?cursor=x&limit=1' } } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.canRead(ref)).toBe('ok');
    expect(user.calls).toEqual(['/wiki/api/v2/pages/1/versions?limit=1']);
  });
  it('maps 404 to notFound and 401/403 to forbidden; other statuses throw', async () => {
    for (const [status, want] of [[404, 'notFound'], [403, 'forbidden'], [401, 'forbidden']] as const) {
      const api = makeConfluenceApi({ user: requester({ '/wiki/api/v2/pages/1/versions?limit=1': { status } }).r, app: requester({}).r });
      expect(await api.canRead(ref)).toBe(want);
    }
    const api = makeConfluenceApi({ user: requester({ '/wiki/api/v2/pages/1/versions?limit=1': { status: 500 } }).r, app: requester({}).r });
    await expect(api.canRead(ref)).rejects.toBeInstanceOf(ConfluenceError);
  });
  it('uses the comment endpoint for comments', async () => {
    const user = requester({ '/wiki/api/v2/footer-comments/1/versions?limit=1': { results: [] } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.canRead({ contentId: '1', type: 'comment', location: 'footer' })).toBe('ok');
  });
});

describe('spaces', () => {
  it('lists spaces with their names for pickers, falling back to the key', async () => {
    const user = requester({ '/wiki/api/v2/spaces?limit=250': { results: [{ key: 'AD', name: 'Acme Demo' }, { key: 'X' }], _links: {} } });
    const api = makeConfluenceApi({ user: user.r, app: requester({}).r });
    expect(await api.listSpaceOptionsAsUser!()).toEqual([{ key: 'AD', name: 'Acme Demo' }, { key: 'X', name: 'X' }]);
  });
  it('lists space keys as the user and as the app, paging', async () => {
    const pages = {
      '/wiki/api/v2/spaces?limit=250': { results: [{ key: 'ENG' }, { key: 'HR' }], _links: { next: '/wiki/api/v2/spaces?cursor=c2&limit=250' } },
      '/wiki/api/v2/spaces?cursor=c2&limit=250': { results: [{ key: 'LEGAL' }], _links: {} },
    };
    const user = requester({ '/wiki/api/v2/spaces?limit=250': { results: [{ key: 'ENG' }], _links: {} } });
    const app = requester(pages);
    const api = makeConfluenceApi({ user: user.r, app: app.r });
    expect(await api.listSpacesAsUser()).toEqual(['ENG']);
    expect(await api.listSpacesAsApp()).toEqual(['ENG', 'HR', 'LEGAL']);
    expect(user.calls.every((c) => c.startsWith('/wiki/api/v2/spaces'))).toBe(true);
  });
});

describe('pack page writes (asUser)', () => {
  function recorder(respond: (path: string, method: string) => { status: number; body?: unknown }) {
    const calls: { path: string; method: string; body?: unknown }[] = [];
    const r: Requester = async (path, init) => {
      const method = init?.method ?? 'GET';
      calls.push({ path, method, ...(init?.body !== undefined ? { body: JSON.parse(init.body) } : {}) });
      const res = respond(path, method);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body ?? {} };
    };
    return { r, calls };
  }
  const page = (id: string, version: number) => ({ id, title: 'Disclosure pack — c1', version: { number: version }, _links: { base: 'https://x.atlassian.net/wiki', webui: `/spaces/HR/pages/${id}/x` } });
  const adf = { type: 'doc', content: [] };

  it('createPage POSTs the ADF as a JSON string under the parent; updatePage PUTs version + title; both asUser', async () => {
    const user = recorder((_p, m) => ({ status: 200, body: page('77', m === 'POST' ? 1 : 2) }));
    const app = recorder(() => ({ status: 500 }));
    const api = makeConfluenceApi({ user: user.r, app: app.r });
    const created = await api.createPage({ spaceId: '123', title: 'Disclosure pack — c1', parentId: '55', adf });
    expect(created).toEqual({ id: '77', title: 'Disclosure pack — c1', version: 1, base: 'https://x.atlassian.net/wiki', url: 'https://x.atlassian.net/wiki/spaces/HR/pages/77/x' });
    expect(user.calls[0]).toEqual({ path: '/wiki/api/v2/pages', method: 'POST', body: { spaceId: '123', status: 'current', title: 'Disclosure pack — c1', parentId: '55', body: { representation: 'atlas_doc_format', value: JSON.stringify(adf) } } });
    await api.updatePage({ id: '77', title: 'Disclosure pack — c1', version: 2, adf });
    expect(user.calls[1]).toMatchObject({ path: '/wiki/api/v2/pages/77', method: 'PUT', body: { id: '77', status: 'current', title: 'Disclosure pack — c1', version: { number: 2 }, body: { representation: 'atlas_doc_format' } } });
    expect(app.calls).toEqual([]);
  });

  it('setRestrictions PUTs read + update for the users (type known) and groups (by id)', async () => {
    const user = recorder(() => ({ status: 200 }));
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    await api.setRestrictions('77', { userIds: ['acc-1'], groupIds: ['gid-1'] });
    const restrictions = { user: [{ type: 'known', accountId: 'acc-1' }], group: [{ type: 'group', id: 'gid-1' }] };
    expect(user.calls).toEqual([{ path: '/wiki/rest/api/content/77/restriction', method: 'PUT', body: [{ operation: 'read', restrictions }, { operation: 'update', restrictions }] }]);
    await expect(api.setRestrictions('77', { userIds: [], groupIds: ['gid-1'] })).rejects.toThrow(/caller/);
  });

  it('setRestrictions surfaces a 400 (caller left out) as ConfluenceError', async () => {
    const api = makeConfluenceApi({ user: recorder(() => ({ status: 400 })).r, app: recorder(() => ({ status: 500 })).r });
    await expect(api.setRestrictions('77', { userIds: ['a'], groupIds: [] })).rejects.toBeInstanceOf(ConfluenceError);
  });

  it('deletePage trashes then purges', async () => {
    const user = recorder(() => ({ status: 204 }));
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    await api.deletePage('77');
    expect(user.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /wiki/api/v2/pages/77', 'DELETE /wiki/api/v2/pages/77?purge=true']);
  });

  it('getSpace, findPage and getPage read v2 as the user; ids are validated', async () => {
    const user = recorder((p) => {
      if (p.startsWith('/wiki/api/v2/spaces?keys=HR')) return { status: 200, body: { results: [{ id: '123', key: 'HR' }], _links: { base: 'https://x.atlassian.net/wiki' } } };
      if (p.startsWith('/wiki/api/v2/pages?space-id=123&title=Disclosure%20packs')) return { status: 200, body: { results: [{ id: '55', title: 'Disclosure packs' }] } };
      if (p.startsWith('/wiki/api/v2/spaces?keys=NOPE')) return { status: 200, body: { results: [] } };
      if (p === '/wiki/api/v2/pages/77') return { status: 200, body: page('77', 4) };
      return { status: 404 };
    });
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    expect(await api.getSpace('HR')).toEqual({ id: '123', base: 'https://x.atlassian.net/wiki' });
    expect(await api.getSpace('NOPE')).toBeUndefined();
    expect(await api.findPage('123', 'Disclosure packs')).toBe('55');
    expect((await api.getPage('77')).version).toBe(4);
    await expect(api.getPage('../x')).rejects.toBeInstanceOf(ShapeError);
    await expect(api.getSpace('bad key"')).rejects.toBeInstanceOf(ShapeError);
  });

  it('getBody returns the version creation time when present', async () => {
    const user = recorder(() => ({ status: 200, body: { status: 'current', version: { number: 2, createdAt: '2026-11-20T08:00:00.000Z' }, body: { atlas_doc_format: { value: JSON.stringify({ type: 'doc', content: [] }) } } } }));
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    expect((await api.getBody({ contentId: '5', type: 'page' }, 2)).when).toBe('2026-11-20T08:00:00.000Z');
  });

  it('getRestrictions reads byOperation (users by accountId, groups by id); a missing list is a ShapeError', async () => {
    const ok = { read: { operation: 'read', restrictions: { user: { results: [{ type: 'known', accountId: 'acc-1' }] }, group: { results: [{ type: 'group', name: 'team', id: 'gid-1' }] } } },
      update: { operation: 'update', restrictions: { user: { results: [{ accountId: 'acc-1' }] }, group: { results: [] } } } };
    const user = recorder(() => ({ status: 200, body: ok }));
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    expect(await api.getRestrictions('77')).toEqual({ read: { userIds: ['acc-1'], groupIds: ['gid-1'] }, update: { userIds: ['acc-1'], groupIds: [] } });
    expect(user.calls[0]).toEqual({ path: '/wiki/rest/api/content/77/restriction/byOperation', method: 'GET' });
    const bad = makeConfluenceApi({ user: recorder(() => ({ status: 200, body: { read: {} } })).r, app: recorder(() => ({ status: 500 })).r });
    await expect(bad.getRestrictions('77')).rejects.toBeInstanceOf(ShapeError);
  });

  it('deletePage: a failed purge after a successful trash throws PurgeFailed', async () => {
    const user = recorder((p) => ({ status: p.endsWith('purge=true') ? 500 : 204 }));
    const api = makeConfluenceApi({ user: user.r, app: recorder(() => ({ status: 500 })).r });
    await expect(api.deletePage('77')).rejects.toBeInstanceOf(PurgeFailed);
    const trashFails = makeConfluenceApi({ user: recorder(() => ({ status: 403 })).r, app: recorder(() => ({ status: 500 })).r });
    const e = await trashFails.deletePage('77').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConfluenceError);
    expect(e).not.toBeInstanceOf(PurgeFailed);
  });
});

