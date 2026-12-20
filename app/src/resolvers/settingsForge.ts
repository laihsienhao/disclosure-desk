import api, { route } from '@forge/api';
import { forgeKvs } from '../store/kvs';
import { forgeConfluence } from '../confluenceForge';
import { fetchMemberOf, isGroupMember } from '../authzForge';
import { forgeSampleApi } from '../sample/sampleForge';
import type { GroupOption } from './settingsHandlers';

/**
 * Forge wiring for the Settings resolver (not unit tested; exercised on the demo site).
 *
 * isAdmin: true only if EITHER check passes, each of which fails closed (any non-OK response or
 * unexpected shape is "no"):
 *  1. asUser GET /wiki/rest/api/user/current?expand=operations lists {operation:'administer', targetType:'application'}
 *     (Confluence reports the global "administer" operation only to Confluence/site administrators); or
 *  2. the user is a member of the built-in administrator group (by name: confluence-administrators or site-admins).
 */
export async function isAdmin(accountId: string): Promise<boolean> {
  try {
    const res = await api.asUser().requestConfluence(route`/wiki/rest/api/user/current?expand=operations`, { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const u = (await res.json()) as { accountId?: unknown; operations?: Array<{ operation?: unknown; targetType?: unknown }> };
      if (u.accountId === accountId && Array.isArray(u.operations) && u.operations.some((o) => o.operation === 'administer' && o.targetType === 'application')) return true;
    }
  } catch { /* fall through to the group check */ }
  for (let start = 0, i = 0; i < 10; i++) {
    const page = await fetchMemberOf(accountId, start, 200);
    if (!page || !Array.isArray(page.results)) return false;
    if (page.results.some((g) => ['confluence-administrators', 'site-admins'].includes(String(g.name ?? '').toLowerCase()))) return true;
    if (page.results.length === 0 || (!page._links?.next && page.results.length < 200)) return false;
    start += page.results.length;
  }
  return false;
}

/**
 * Group picker: GET /wiki/rest/api/group lists groups with `id` and `name` (scope read:confluence-groups),
 * run asUser; the name filter is applied here. Reads at most 5 pages of 200.
 */
export async function searchGroups(query: string): Promise<GroupOption[]> {
  const q = query.toLowerCase();
  const out: GroupOption[] = [];
  for (let start = 0, i = 0; i < 5; i++) {
    const res = await api.asUser().requestConfluence(route`/wiki/rest/api/group?start=${start}&limit=200`, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Group list failed (HTTP ${res.status}).`);
    const j = (await res.json()) as { results?: Array<{ id?: unknown; name?: unknown }>; size?: number };
    const rows = Array.isArray(j.results) ? j.results : [];
    for (const g of rows) if (typeof g.id === 'string' && typeof g.name === 'string' && g.name.toLowerCase().includes(q)) out.push({ id: g.id, name: g.name });
    if (rows.length < 200) break;
    start += rows.length;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export const settingsForgeDeps = { kvs: forgeKvs, isAdmin, searchGroups, isGroupMember, listSpaces: async () => { const api = forgeConfluence(); return api.listSpaceOptionsAsUser ? api.listSpaceOptionsAsUser() : (await api.listSpacesAsUser()).map((key) => ({ key, name: key })); }, sampleApi: forgeSampleApi };
