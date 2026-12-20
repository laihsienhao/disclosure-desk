import { describe, it, expect, vi } from 'vitest';
import { requireCaseTeam, requireSiteAdmin, NotAuthorized, makeIsGroupMember, type AuthzDeps, type MemberOfPage } from '../src/authz';
import type { Settings } from '../src/store/types';

const settings = (g?: string): Settings => ({ retentionDays: 90, defaultRegime: 'UK', discloseStaffNamesDefault: true, idPatterns: [], ...(g === undefined ? {} : { caseTeamGroup: g }) });
const deps = (g: string | undefined, member: AuthzDeps['isGroupMember']): AuthzDeps => ({ settings: settings(g), isGroupMember: member });

describe('requireCaseTeam', () => {
  it('allows a member and checks the group id', async () => {
    const m = vi.fn().mockResolvedValue(true);
    await expect(requireCaseTeam('acc', deps('gid', m))).resolves.toBeUndefined();
    expect(m).toHaveBeenCalledWith('acc', 'gid');
  });
  it('refuses a non-member', async () => {
    await expect(requireCaseTeam('acc', deps('gid', async () => false))).rejects.toBeInstanceOf(NotAuthorized);
    await expect(requireCaseTeam('acc', deps('gid', async () => false))).rejects.toMatchObject({ code: 'NOT_A_MEMBER' });
    await expect(requireCaseTeam('acc', deps(undefined, async () => true))).rejects.toMatchObject({ code: 'NO_CASE_TEAM_GROUP' });
    await expect(requireCaseTeam('acc', deps('gid', async () => { throw new Error('boom'); }))).rejects.toMatchObject({ code: 'AUTH_UNVERIFIED' });
  });
  it('fails closed when no group is configured, without asking membership', async () => {
    const m = vi.fn().mockResolvedValue(true);
    for (const g of [undefined, '', '   ']) await expect(requireCaseTeam('acc', deps(g, m))).rejects.toBeInstanceOf(NotAuthorized);
    expect(m).not.toHaveBeenCalled();
  });
  it('fails closed when the membership call fails', async () => {
    await expect(requireCaseTeam('acc', deps('gid', async () => { throw new Error('boom'); }))).rejects.toBeInstanceOf(NotAuthorized);
  });
  it('refuses a missing or empty accountId without asking membership', async () => {
    const m = vi.fn().mockResolvedValue(true);
    for (const a of [undefined, null, '', '  ']) await expect(requireCaseTeam(a as never, deps('gid', m))).rejects.toBeInstanceOf(NotAuthorized);
    expect(m).not.toHaveBeenCalled();
  });
  it('only a strict true counts', async () => {
    await expect(requireCaseTeam('acc', deps('gid', (async () => 'yes') as never))).rejects.toBeInstanceOf(NotAuthorized);
  });
});

describe('group id normalisation', () => {
  it('compares ids case-insensitively and trimmed', async () => {
    const isGroupMember = makeIsGroupMember(async () => ({ results: [{ id: '6FE1349C-AAAA-bbbb-CCCC-0123456789ab' }] }));
    expect(await isGroupMember('a', ' 6fe1349c-aaaa-BBBB-cccc-0123456789AB ')).toBe(true);
    expect(await isGroupMember('a', 'different')).toBe(false);
  });
});

describe('requireSiteAdmin', () => {
  it('allows admins, refuses others, errors and blank ids', async () => {
    await expect(requireSiteAdmin('a', { isSiteAdmin: async () => true })).resolves.toBeUndefined();
    await expect(requireSiteAdmin('a', { isSiteAdmin: async () => false })).rejects.toBeInstanceOf(NotAuthorized);
    await expect(requireSiteAdmin('a', { isSiteAdmin: async () => { throw new Error('x'); } })).rejects.toBeInstanceOf(NotAuthorized);
    await expect(requireSiteAdmin('', { isSiteAdmin: async () => true })).rejects.toBeInstanceOf(NotAuthorized);
  });
});

const groups = (ids: string[]) => ids.map((id) => ({ id, name: id }));
describe('makeIsGroupMember pagination', () => {
  it('finds the group on a later page via _links.next', async () => {
    const pages: MemberOfPage[] = [
      { results: groups(['a', 'b']), _links: { next: '/x' } },
      { results: groups(['c', 'gid']) },
    ];
    const fetchPage = vi.fn(async (_a: string, start: number) => pages[start === 0 ? 0 : 1]);
    expect(await makeIsGroupMember(fetchPage)('acc', 'gid')).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage.mock.calls[1]?.[1]).toBe(2);
  });
  it('keeps paging on full pages even without a next link, and returns false at the end', async () => {
    const all = Array.from({ length: 250 }, (_, i) => `g${i}`);
    const fetchPage = vi.fn(async (_a: string, start: number, limit: number) => ({ results: groups(all.slice(start, start + limit)) }));
    expect(await makeIsGroupMember(fetchPage)('acc', 'g249')).toBe(true);
    expect(await makeIsGroupMember(fetchPage)('acc', 'nope')).toBe(false);
  });
  it('throws (never false) when a call fails mid-way', async () => {
    let n = 0;
    const fetchPage = async () => (n++ === 0 ? { results: groups(['a']), _links: { next: '/n' } } : undefined);
    await expect(makeIsGroupMember(fetchPage)('acc', 'gid')).rejects.toThrow();
  });
  it('throws on a malformed body and on an endless next chain', async () => {
    await expect(makeIsGroupMember(async () => ({}) as MemberOfPage)('a', 'g')).rejects.toThrow();
    await expect(makeIsGroupMember(async () => ({ results: groups(['a']), _links: { next: '/n' } }))('a', 'g')).rejects.toThrow();
  });
  it('does not match on group name', async () => {
    expect(await makeIsGroupMember(async () => ({ results: [{ id: 'other', name: 'gid' }] }))('a', 'gid')).toBe(false);
  });
  it('integrates: a thrown fetch means requireCaseTeam refuses', async () => {
    const isGroupMember = makeIsGroupMember(async () => undefined);
    await expect(requireCaseTeam('acc', { settings: settings('gid'), isGroupMember })).rejects.toBeInstanceOf(NotAuthorized);
  });
});
