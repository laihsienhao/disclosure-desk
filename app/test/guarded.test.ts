import { describe, it, expect, vi } from 'vitest';
import { makeGuards } from '../src/guarded';
import { NotAuthorized } from '../src/authz';
import { memoryKvs } from './store/memoryKvs';
import { saveSettings, getSettings } from '../src/store/settings';

async function setup(group: string | undefined, member: boolean | Error = true) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), ...(group ? { caseTeamGroup: group } : {}) });
  const isGroupMember = vi.fn(async () => { if (member instanceof Error) throw member; return member; });
  return { ...makeGuards({ kvs, isGroupMember }), isGroupMember, kvs };
}

describe('guardedResolver', () => {
  it('runs the handler for a member using context.accountId, passing the request through', async () => {
    const g = await setup('gid');
    const h = vi.fn(async (req: { payload: number; context: { accountId?: string } }) => req.payload + 1);
    expect(await g.guardedResolver(h)({ payload: 1, context: { accountId: 'acc' } })).toBe(2);
    expect(g.isGroupMember).toHaveBeenCalledWith('acc', 'gid');
  });
  it('returns a typed refusal (never the handler result) for non-member, blank/missing id, no group, lookup error', async () => {
    const cases: [string, Awaited<ReturnType<typeof setup>>, unknown, string][] = [
      ['non-member', await setup('gid', false), { accountId: 'a' }, 'NOT_A_MEMBER'],
      ['empty', await setup('gid'), { accountId: '' }, 'NOT_A_MEMBER'],
      ['missing', await setup('gid'), {}, 'NOT_A_MEMBER'],
      ['no context', await setup('gid'), undefined, 'NOT_A_MEMBER'],
      ['no group', await setup(undefined), { accountId: 'a' }, 'NO_CASE_TEAM_GROUP'],
      ['error', await setup('gid', new Error('x')), { accountId: 'a' }, 'AUTH_UNVERIFIED'],
    ];
    for (const [, g, context, code] of cases) {
      const h = vi.fn(async () => 'secret');
      const r = await g.guardedResolver(h)({ payload: {}, context } as never);
      expect(r).toEqual({ error: { code, message: expect.stringMatching(/^Not authorised/) } });
      expect(h).not.toHaveBeenCalled();
    }
  });
  it('errors thrown by the handler itself still reject (only the guard turns into a result)', async () => {
    const g = await setup('gid');
    await expect(g.guardedResolver(async () => { throw new Error('Case not found.'); })({ context: { accountId: 'a' } } as never)).rejects.toThrow('Case not found.');
    await expect(g.guardedResolver(async () => { throw new NotAuthorized(); })({ context: { accountId: 'a' } } as never)).rejects.toBeInstanceOf(NotAuthorized);
  });
  it('loads settings fresh on every call', async () => {
    const g = await setup('gid');
    const w = g.guardedResolver(async () => 'ok');
    await w({ context: { accountId: 'a' } } as never);
    await saveSettings(g.kvs, { ...(await getSettings(g.kvs)), caseTeamGroup: 'other' });
    await w({ context: { accountId: 'a' } } as never);
    expect(g.isGroupMember).toHaveBeenLastCalledWith('a', 'other');
  });
});

describe('settings failure', () => {
  it('is an AUTH_UNVERIFIED refusal without leaking the KVS error', async () => {
    const kvs = memoryKvs();
    const broken = { ...kvs, get: async () => { throw new Error('KVS secret internals'); } };
    const g = makeGuards({ kvs: broken as never, isGroupMember: async () => true });
    const h = vi.fn();
    const r = await g.guardedResolver(h)({ context: { accountId: 'a' } } as never);
    expect(r).toMatchObject({ error: { code: 'AUTH_UNVERIFIED' } });
    expect(JSON.stringify(r)).not.toMatch(/KVS/);
    expect(h).not.toHaveBeenCalled();
    // Rovo actions share the check but still refuse by throwing
    await expect(g.guardedAction(h)({}, { principal: { accountId: 'a' } })).rejects.toBeInstanceOf(NotAuthorized);
  });
});

describe('guardedAction', () => {
  it('uses requestContext.principal.accountId, ignoring any payload accountId', async () => {
    const g = await setup('gid');
    const h = vi.fn(async (p: { x: number }) => p.x);
    expect(await g.guardedAction(h)({ x: 5, accountId: 'spoof', context: { accountId: 'spoof' } } as never, { principal: { accountId: 'real' } })).toBe(5);
    expect(g.isGroupMember).toHaveBeenCalledWith('real', 'gid');
  });
  it('refuses without calling the handler', async () => {
    for (const rc of [undefined, {}, { principal: {} }, { principal: { accountId: '' } }, { principal: { accountId: 'a' } }]) {
      const g = await setup('gid', rc && 'principal' in rc && rc.principal && (rc.principal as { accountId?: string }).accountId === 'a' ? false : true);
      const h = vi.fn(async () => 'secret');
      await expect(g.guardedAction(h)({ context: { accountId: 'spoof' } } as never, rc as never)).rejects.toBeInstanceOf(NotAuthorized);
      expect(h).not.toHaveBeenCalled();
    }
  });
});
