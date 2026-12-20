import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeSettingsHandlers, SETTINGS_MODULE_KEY, type SettingsDeps } from '../../src/resolvers/settingsHandlers';
import { memoryKvs } from '../store/memoryKvs';
import { getSettings } from '../../src/store/settings';
import type { SampleApi } from '../../src/sample/loader';

const api: SampleApi = {
  getSpace: async () => ({ id: 'S' }), findPage: async () => undefined, createPage: async () => ({ id: '5' }),
  createFooterComment: async () => {}, searchIds: async () => [],
};
function make(over: Partial<SettingsDeps> = {}) {
  const kvs = memoryKvs();
  const deps: SettingsDeps = {
    kvs, isAdmin: async (id) => id === 'admin', searchGroups: async () => [{ id: 'g-1', name: 'privacy-team' }],
    isGroupMember: async () => true, listSpaces: async () => [{ key: 'HR', name: 'Human Resources' }], sampleApi: () => api, ...over,
  };
  return { h: makeSettingsHandlers(deps), kvs };
}
const req = (payload?: unknown, ctx: Record<string, unknown> = { accountId: 'admin', moduleKey: SETTINGS_MODULE_KEY }) => ({ payload, context: ctx } as never);
const NOT_ADMIN = { error: { code: 'NOT_ADMIN', message: expect.any(String) } };
afterEach(() => { delete process.env.DD_CASE_TEAM_GROUP; });

describe('settings admin gate (fails closed)', () => {
  it('refuses every handler for a non-admin', async () => {
    const { h } = make();
    for (const name of Object.keys(h) as Array<keyof typeof h>) expect(await h[name](req({}, { accountId: 'bob', moduleKey: SETTINGS_MODULE_KEY }))).toEqual(NOT_ADMIN);
  });
  it('refuses the wrong module key (e.g. called from the Desk) and a missing module key', async () => {
    const { h } = make();
    expect(await h.getSettings(req({}, { accountId: 'admin', moduleKey: 'disclosure-desk' }))).toEqual(NOT_ADMIN);
    expect(await h.getSettings(req({}, { accountId: 'admin' }))).toEqual(NOT_ADMIN);
  });
  it('refuses a missing accountId and an admin check that throws or returns non-true', async () => {
    expect(await make().h.getSettings(req({}, { moduleKey: SETTINGS_MODULE_KEY }))).toEqual(NOT_ADMIN);
    expect(await make({ isAdmin: async () => { throw new Error('x'); } }).h.getSettings(req())).toEqual(NOT_ADMIN);
    expect(await make({ isAdmin: async () => 'yes' as never }).h.getSettings(req())).toEqual(NOT_ADMIN);
  });
  it('does not save anything for a non-admin', async () => {
    const { h, kvs } = make();
    await h.saveSettings(req({ retentionDays: 5 }, { accountId: 'bob', moduleKey: SETTINGS_MODULE_KEY }));
    expect(kvs.data.size).toBe(0);
  });
});

describe('settings handlers', () => {
  it('lists spaces by name for the sample picker, without personal spaces', async () => {
    const { h } = make({ listSpaces: async () => [{ key: 'ZZ', name: 'Zebra' }, { key: '~712020:abc', name: 'Sam' }, { key: 'AD', name: 'Acme Demo' }] });
    expect(await h.listSpaces(req())).toEqual([{ key: 'AD', name: 'Acme Demo' }, { key: 'ZZ', name: 'Zebra' }]);
  });
  it('saves a group by id and retention, and getSettings reports source and membership', async () => {
    const { h, kvs } = make({ isGroupMember: async () => false });
    expect(await h.saveSettings(req({ caseTeamGroup: 'g-1', caseTeamGroupName: 'privacy-team', retentionDays: 45, idPatterns: ['E-\\d{5}'] }))).toEqual({ saved: true });
    const r = await h.getSettings(req()) as { settings: { caseTeamGroup: string; caseTeamGroupName: string; retentionDays: number }; groupSource: string; adminInGroup: boolean };
    expect(r.settings).toMatchObject({ caseTeamGroup: 'g-1', caseTeamGroupName: 'privacy-team', retentionDays: 45 });
    expect(r.groupSource).toBe('saved');
    expect(r.adminInGroup).toBe(false);
    expect((await getSettings(kvs)).caseTeamGroup).toBe('g-1');
  });
  it('a saved group overrides DD_CASE_TEAM_GROUP; the env var is the fallback', async () => {
    process.env.DD_CASE_TEAM_GROUP = 'env-group';
    const { h, kvs } = make();
    expect(((await h.getSettings(req())) as { groupSource: string }).groupSource).toBe('env');
    await h.saveSettings(req({ caseTeamGroup: 'g-1' }));
    expect((await getSettings(kvs)).caseTeamGroup).toBe('g-1');
    expect(((await h.getSettings(req())) as { groupSource: string }).groupSource).toBe('saved');
  });
  it('rejects bad input without saving', async () => {
    const { h, kvs } = make();
    for (const p of [{ caseTeamGroup: '' }, { caseTeamGroup: 'a b' }, { retentionDays: 0 }, { retentionDays: 1.5 }, { defaultRegime: 'US' }, { idPatterns: ['('] }, { idPatterns: 'x' }, { discloseStaffNamesDefault: 'yes' }]) {
      expect(await h.saveSettings(req(p))).toMatchObject({ error: { code: 'INVALID' } });
    }
    expect(kvs.data.size).toBe(0);
  });
  it('searchGroups returns {id,name} only', async () => {
    const { h } = make({ searchGroups: async () => [{ id: 'g-1', name: 'privacy-team', extra: 1 } as never] });
    expect(await h.searchGroups(req({ query: 'priv' }))).toEqual([{ id: 'g-1', name: 'privacy-team' }]);
  });
  it('loadSample is refused until a case-team group is saved, then loads', async () => {
    const { h } = make();
    expect(await h.loadSample(req({ spaceKey: 'HR' }))).toMatchObject({ error: { code: 'NO_CASE_TEAM_GROUP' } });
    await h.saveSettings(req({ caseTeamGroup: 'g-1' }));
    expect(await h.loadSample(req({ spaceKey: 'HR' }))).toMatchObject({ done: true, parentPageId: '5', caseId: expect.any(String) });
  });
  it('loadSample validates the space key', async () => {
    const { h } = make();
    await h.saveSettings(req({ caseTeamGroup: 'g-1' }));
    expect(await h.loadSample(req({ spaceKey: 'a b' }))).toMatchObject({ error: { code: 'INVALID' } });
  });
});

describe('stored defaults', () => {
  it('with nothing saved: retention 30 and the employee-ID pattern active', async () => {
    const s = await getSettings(memoryKvs());
    expect(s.retentionDays).toBe(30);
    expect(s.idPatterns).toEqual(['E-\\d{5}']);
  });
});
