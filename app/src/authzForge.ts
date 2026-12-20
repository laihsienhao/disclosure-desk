import api, { route } from '@forge/api';
import { makeIsGroupMember, type FetchMemberOf, type MemberOfPage } from './authz';

/** Forge wiring (not unit tested; exercised on the demo site). Uses asApp: membership lookup needs no user content access. */
export const fetchMemberOf: FetchMemberOf = async (accountId, start, limit) => {
  const res = await api.asApp().requestConfluence(
    route`/wiki/rest/api/user/memberof?accountId=${accountId}&start=${start}&limit=${limit}`,
    { headers: { Accept: 'application/json' } },
  );
  if (!res.ok) return undefined;
  return (await res.json()) as MemberOfPage;
};
export const isGroupMember = makeIsGroupMember(fetchMemberOf);

import { forgeKvs } from './store/kvs';
import { makeGuards } from './guarded';
/** Production guards: import these in resolvers, Rovo actions and MCP handlers. */
export const { guardedResolver, guardedAction } = makeGuards({ kvs: forgeKvs, isGroupMember });
