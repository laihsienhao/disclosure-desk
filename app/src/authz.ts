import type { Settings } from './store/types';

/** Why the guard refused: the Desk branches on this code (never on message text). */
export type GuardCode = 'NO_CASE_TEAM_GROUP' | 'NOT_A_MEMBER' | 'AUTH_UNVERIFIED';

export class NotAuthorized extends Error {
  constructor(message = 'Not authorised: case team members only.', readonly code: GuardCode = 'NOT_A_MEMBER') { super(message); this.name = 'NotAuthorized'; }
}

export interface AuthzDeps {
  settings: Settings;
  /** Must report membership of the group *id*. May throw; any throw means refusal. */
  isGroupMember(accountId: string, groupId: string): Promise<boolean>;
}

/**
 * Guard for every resolver, Rovo action and MCP tool. Fails closed:
 * missing/blank accountId, no configured group, a failed membership call, or
 * a non-member all throw NotAuthorized. Site admins get no implicit access
 * (use requireSiteAdmin for the settings page only).
 */
export async function requireCaseTeam(accountId: string | undefined | null, deps: AuthzDeps): Promise<void> {
  if (typeof accountId !== 'string' || accountId.trim() === '') throw new NotAuthorized();
  const group = deps.settings.caseTeamGroup;
  if (typeof group !== 'string' || group.trim() === '') throw new NotAuthorized('Not authorised: no case team group is configured.', 'NO_CASE_TEAM_GROUP');
  let ok: boolean;
  try { ok = await deps.isGroupMember(accountId, group); } catch { throw new NotAuthorized('Not authorised: membership could not be verified.', 'AUTH_UNVERIFIED'); }
  if (ok !== true) throw new NotAuthorized();
}

/** Settings page guard (so an admin can pick the case team group before one exists). */
export async function requireSiteAdmin(accountId: string | undefined | null, deps: { isSiteAdmin(accountId: string): Promise<boolean> }): Promise<void> {
  if (typeof accountId !== 'string' || accountId.trim() === '') throw new NotAuthorized();
  let ok: boolean;
  try { ok = await deps.isSiteAdmin(accountId); } catch { throw new NotAuthorized('Not authorised: admin status could not be verified.', 'AUTH_UNVERIFIED'); }
  if (ok !== true) throw new NotAuthorized();
}

export interface GroupRef { id: string; name?: string }
export interface MemberOfPage { results?: GroupRef[]; size?: number; _links?: { next?: string } }
/** Fetches one page of /wiki/rest/api/user/memberof. Returns undefined on a non-OK response. */
export type FetchMemberOf = (accountId: string, start: number, limit: number) => Promise<MemberOfPage | undefined>;

const norm = (x: unknown) => String(x).trim().toLowerCase();
const MAX_PAGES = 50;
const PAGE_SIZE = 200;

/**
 * Membership check by group id with pagination (start/limit, continuing while
 * _links.next is present or a page comes back full). Throws on any failed call,
 * so a half-read list can never be mistaken for "not a member".
 */
export function makeIsGroupMember(fetchPage: FetchMemberOf) {
  return async (accountId: string, groupId: string): Promise<boolean> => {
    let start = 0;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await fetchPage(accountId, start, PAGE_SIZE);
      if (!page || !Array.isArray(page.results)) throw new Error('memberof call failed');
      if (page.results.some((g) => norm(g.id) === norm(groupId))) return true;
      if (page.results.length === 0 && !page._links?.next) return false;
      if (!page._links?.next && page.results.length < PAGE_SIZE) return false;
      start += page.results.length || PAGE_SIZE;
    }
    throw new Error('memberof: too many pages');
  };
}
