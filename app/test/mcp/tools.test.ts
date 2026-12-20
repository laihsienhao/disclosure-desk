import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeMcpTools, MCP_TOOL_KEYS } from '../../src/mcp/tools';
import { makeGuards } from '../../src/guarded';
import { memoryKvs } from '../store/memoryKvs';
import { getSettings, saveSettings } from '../../src/store/settings';
import { createCase } from '../../src/store/cases';
import { upsertItem } from '../../src/store/items';
import { saveKnownPeople } from '../../src/store/people';
import { addSearchRun } from '../../src/store/searchRuns';
import { addHoldEvent } from '../../src/store/holdEvents';
import type { SubjectProfile } from '../../src/engine/types';
import type { Item } from '../../src/store/types';

const dir = fileURLToPath(new URL('../../../fixtures/acme/', import.meta.url));
const json = <T>(p: string): T => JSON.parse(readFileSync(dir + p, 'utf8')) as T;
const key = json<{ knownPeople: string[]; files: Record<string, { text: string; type: string }[]> }>('answer-key.json');
const subject = json<SubjectProfile>('subject.json');
const pageNames = readdirSync(dir + 'pages').filter((f) => f.endsWith('.adf.json')).sort();
const title = (f: string) => 'Acme: ' + f.replace(/^\d+-/, '').replace('.adf.json', '').replace(/-/g, ' ');

const PERSONAL = '~712020:a1b2c3d4-0002-4000-8000-000000000002';
const CASE_TITLE = 'DSAR — Jordan Rivers';

async function setup(member = true) {
  const kvs = memoryKvs();
  await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid' });
  const guards = makeGuards({ kvs, isGroupMember: vi.fn(async () => member) });
  const tools = makeMcpTools({ guardedAction: guards.guardedAction, kvs, now: () => '2026-12-15T10:00:00.000Z' });
  return { kvs, tools };
}
const ctx = { principal: { accountId: 'acc-staff' } };

async function seedAcme(kvs: ReturnType<typeof memoryKvs>) {
  await createCase(kvs, { id: 'acme', ownerAccountId: 'acc-owner', subject, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, status: 'reviewing', policy: { discloseStaffNames: false }, ...({ title: CASE_TITLE } as object) });
  await saveKnownPeople(kvs, 'acme', key.knownPeople);
  const mk = (id: string, t: string, decision: Item['decision'], space = 'ACME'): Item => ({ caseId: 'acme', contentId: id, type: 'page', spaceKey: space, title: t, pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned', 'text:Jordan Rivers'], spans: [], overrides: [], decision, ambiguousConfirmed: false, specialHints: ['privilege'], ...(decision === 'withhold' ? { withholdReason: 'legal privilege: Megan Doherty advised' } : {}) });
  for (const [i, f] of pageNames.entries()) await upsertItem(kvs, mk(String(1000 + i), title(f), i % 3 === 0 ? 'withhold' : i % 3 === 1 ? 'disclose' : 'unreviewed'));
  await upsertItem(kvs, mk('2000', 'Notes in personal space', 'unreviewed', PERSONAL));
  await addSearchRun(kvs, {
    caseId: 'acme', at: '2026-12-02T09:00:00.000Z', byAccountId: '712020:staff',
    queries: [{ cql: 'text ~ "\\"Jordan Rivers\\""', hits: 22 }, { cql: `text ~ "Jordan" AND space in ("ACME","${PERSONAL}")`, hits: 4, capped: true }],
    newItems: 22, note: 'First-name search for Jordan in ACME and Sam Patel',
    coverage: { searchedSpaces: ['ACME', PERSONAL], gapSpaces: ['HR', '~sam.patel'], outOfScope: [{ space: 'PRIV', reason: 'Megan Doherty asked to leave drafts out' }] },
  });
  await addHoldEvent(kvs, { id: 'e1', caseId: 'acme', contentId: '1001', fromVersion: 2, toVersion: 3, at: '2026-12-05T00:00:00.000Z', kind: 'edited', actorAccountId: '712020:a1b2c3d4-0002-4000-8000-000000000002', snapshotted: true });
}

describe('MCP tools', () => {
  it('exposes exactly the three keys', () => {
    expect([...MCP_TOOL_KEYS]).toEqual(['list-cases', 'get-case-status', 'get-search-log-summary']);
  });

  it('returns metadata only: no personal data anywhere in any tool output', async () => {
    const { kvs, tools } = await setup();
    await seedAcme(kvs);
    const outs = [await tools['list-cases']({}, ctx), await tools['get-case-status']({ caseId: 'acme' }, ctx), await tools['get-search-log-summary']({ caseId: 'acme' }, ctx)];
    const s = JSON.stringify(outs);
    const forbidden = new Set<string>(['Jordan', 'Rivers', 'example.com', 'E-10442', 'Sam Patel', 'Megan Doherty', 'sam.patel', '712020', 'acc-', '~', 'ACME', 'HR', 'PRIV', 'DSAR', 'legal privilege', 'text ~', 'CQL', 'First-name', ...pageNames.map(title), 'Notes in personal space', CASE_TITLE, ...key.knownPeople]);
    for (const e of Object.values(key.files).flat()) if (e.type !== 'subject' || e.text.length > 3) forbidden.add(e.text);
    const leaks = [...forbidden].filter((f) => s.includes(f));
    expect(leaks).toEqual([]);
    expect(s).toContain('acme');
  });

  it('list-cases and get-case-status report status, dates and counts', async () => {
    const { kvs, tools } = await setup();
    await seedAcme(kvs);
    const list = (await tools['list-cases']({}, ctx)) as { cases: Record<string, unknown>[] };
    expect(list.cases).toHaveLength(1);
    const c = (await tools['get-case-status']({ caseId: 'acme' }, ctx)) as Record<string, any>;
    expect(c).toMatchObject({ caseId: 'acme', regime: 'UK', status: 'reviewing', receivedOn: '2026-12-01', dueOn: '2027-01-01', daysLeft: 17, extended: false, holdAlertCount: 1 });
    expect(c.itemCounts.total).toBe(15);
    expect(c.itemCounts.disclose + c.itemCounts.withhold + c.itemCounts.unreviewed).toBe(15);
    expect(list.cases[0]).toEqual(expect.objectContaining({ caseId: 'acme', dueOn: '2027-01-01' }));
  });

  it('get-search-log-summary returns counts only', async () => {
    const { kvs, tools } = await setup();
    await seedAcme(kvs);
    expect(await tools['get-search-log-summary']({ caseId: 'acme' }, ctx)).toEqual({
      caseId: 'acme', runCount: 1, lastRunAt: '2026-12-02T09:00:00.000Z', queryCount: 2, totalHits: 26,
      spacesSearched: 2, spacesNotVisible: 2, spacesOutOfScope: 1,
    });
  });

  it('refuses non-members, a missing caller, and bad or unknown case ids', async () => {
    const { kvs, tools } = await setup(false);
    await seedAcme(kvs);
    for (const k of MCP_TOOL_KEYS) await expect(tools[k]({ caseId: 'acme' }, ctx)).rejects.toThrow(/Not authorised/);
    const ok = await setup(true);
    await seedAcme(ok.kvs);
    for (const k of MCP_TOOL_KEYS) {
      await expect(ok.tools[k]({ caseId: 'acme' }, {})).rejects.toThrow(/Not authorised/);
      await expect(ok.tools[k]({ caseId: 'acme' }, { principal: { accountId: '  ' } })).rejects.toThrow(/Not authorised/);
    }
    expect(await ok.tools['get-case-status']({ caseId: 'nope' }, ctx)).toEqual({ error: 'Case not found.' });
    expect(await ok.tools['get-case-status']({ caseId: '../x' }, ctx)).toHaveProperty('error');
  });
});
