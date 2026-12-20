import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildPack } from '../../src/services/packService';
import { ConfluenceError, type ConfluenceWriteApi } from '../../src/confluenceApi';
import type { AdfNode, SubjectProfile } from '../../src/engine/types';
import { createCase } from '../../src/store/cases';
import { upsertItem } from '../../src/store/items';
import { saveKnownPeople } from '../../src/store/people';
import { addSearchRun } from '../../src/store/searchRuns';
import { addHoldEvent } from '../../src/store/holdEvents';
import { addAudit } from '../../src/store/audit';
import { adfText, INTERNAL_HEADING } from '../../src/engine/pack';
import { getSettings, saveSettings } from '../../src/store/settings';
import type { Item } from '../../src/store/types';
import { memoryKvs } from '../store/memoryKvs';

/**
 * Leak test: build a whole pack from the acme fixtures, every item disclosed, staff names
 * redacted, and check that no keyed third-party name, mention, email, phone or id appears ANYWHERE in
 * the ADF sent to Confluence (text, attributes, links), and that no account id is sent at all.
 */
const dir = fileURLToPath(new URL('../../../fixtures/acme/', import.meta.url));
const json = <T>(p: string): T => JSON.parse(readFileSync(dir + p, 'utf8')) as T;
const key = json<{ knownPeople: string[]; idPatterns: string[]; files: Record<string, { text: string; type: string }[]> }>('answer-key.json');
const subject = json<SubjectProfile>('subject.json');
const pageNames = readdirSync(dir + 'pages').filter((f) => f.endsWith('.adf.json')).sort();
const comments = json<{ pageFile: string; adf: AdfNode }[]>('comments.json');

const docs = new Map<string, { adf: AdfNode; title: string; type: Item['type'] }>();
pageNames.forEach((f, i) => docs.set(String(1000 + i), { adf: json<AdfNode>('pages/' + f), type: 'page', title: f.replace(/^\d+-/, '').replace('.adf.json', '').replace(/-/g, ' ') }));
comments.forEach((c, i) => docs.set(String(2000 + i), { adf: c.adf, type: 'comment', title: `Re: ${c.pageFile.replace(/^\d+-/, '').replace('.adf.json', '').replace(/-/g, ' ')}` }));

/** A disclosed item deleted after the request with no held copy: rendered as unavailable. */
const GONE = '3000';
/** Third-party identifiers that must never reach the pack through space keys or staff free text. */
const TP_ACCOUNT = '712020:a1b2c3d4-0002-4000-8000-000000000002';
const PERSONAL = [`~${TP_ACCOUNT}`, '~sam.patel', '~megan.doherty'];

function fakeApi(): { api: ConfluenceWriteApi; sent: AdfNode[]; titles: string[] } {
  const sent: AdfNode[] = [];
  const titles: string[] = [];
  let v = 1;
  const restricted = new Map<string, { userIds: string[]; groupIds: string[] }>();
  const api: ConfluenceWriteApi = {
    async search() { throw new Error('n/a'); },
    async versionsAt() { throw new Error('n/a'); },
    async listSpacesAsUser() { return []; }, async listSpacesAsApp() { return []; },
    async canRead() { return 'ok'; },
    async getBody(ref, version) {
      if (ref.contentId === GONE) throw new ConfluenceError(404, 'HTTP 404');
      return { adf: docs.get(ref.contentId)!.adf, version: version ?? 3 };
    },
    async getSpace() { return { id: 'sp1', base: 'https://acme.atlassian.net/wiki' }; },
    async findPage() { return 'parent-1'; },
    async getPage(id) { return { id, title: 'Disclosure pack — acme', version: v }; },
    async createPage(p) { sent.push(p.adf); titles.push(p.title); return { id: '9001', title: p.title, version: v }; },
    async updatePage(p) { sent.push(p.adf); titles.push(p.title); v = p.version; return { id: p.id, title: p.title, version: v }; },
    async setRestrictions(id, r) { restricted.set(id, r); },
    async getRestrictions(id) { const r = restricted.get(id)!; return { read: r, update: r }; },
    async deletePage() {},
    async userName(id) { return id === 'acc-teammember' ? 'Terry Member' : undefined; },
  };
  return { api, sent, titles };
}

describe('pack leak test (acme fixtures)', () => {
  it('no third-party name, mention, email, phone or id survives anywhere in the pack ADF', async () => {
    const kvs = memoryKvs();
    await saveSettings(kvs, { ...(await getSettings(kvs)), caseTeamGroup: 'gid', idPatterns: key.idPatterns });
    await createCase(kvs, { id: 'acme', ownerAccountId: 'acc-owner', subject, regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, status: 'reviewing', policy: { discloseStaffNames: false } });
    await saveKnownPeople(kvs, 'acme', key.knownPeople);
    for (const [id, d] of docs) {
      await upsertItem(kvs, { caseId: 'acme', contentId: id, type: d.type, spaceKey: 'ACME', title: d.title, pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'disclose', ambiguousConfirmed: true, specialHints: [], ...(d.type === 'comment' ? { location: 'footer' as const, parentId: '1000' } : {}) });
    }
    // Personal spaces in coverage, note and first-name CQL; staff free text naming third parties.
    await addSearchRun(kvs, {
      caseId: 'acme', at: '2026-12-02T09:00:00.000Z', byAccountId: '712020:staff',
      queries: [
        { cql: 'text ~ "\\"Jordan Rivers\\""', hits: 22 },
        { cql: `text ~ "Jordan" AND space in ("ACME","${PERSONAL[0]}","${PERSONAL[1]}") AND type in (page, blogpost, comment)`, hits: 4 },
      ],
      newItems: 22,
      note: `First-name search limited to spaces where full-name, alias, email or ID searches found hits (ACME, ${PERSONAL[0]}, ${PERSONAL[1]}); its hits are ambiguous until a reviewer checks them.`,
      coverage: { searchedSpaces: ['ACME', PERSONAL[1]!], gapSpaces: [PERSONAL[0]!, PERSONAL[2]!], outOfScope: [{ space: PERSONAL[2]!, reason: 'Megan Doherty asked us to leave her drafts out; call 07700 900123' }] },
    });
    await upsertItem(kvs, { caseId: 'acme', contentId: '2900', type: 'page', spaceKey: 'ACME', title: 'Notes for Kwame Mensah', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'withhold', withholdReason: 'other:Grace Adeyemi (grace.adeyemi@example.com) objected', ambiguousConfirmed: true, specialHints: [] });
    await upsertItem(kvs, { caseId: 'acme', contentId: GONE, type: 'page', spaceKey: 'ACME', title: 'Purged page about Chris Walker', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'disclose', ambiguousConfirmed: true, specialHints: [] });
    await addHoldEvent(kvs, { id: `${GONE}-deleted`, caseId: 'acme', contentId: GONE, fromVersion: 2, at: '2026-12-06T00:00:00.000Z', kind: 'deleted', actorAccountId: TP_ACCOUNT, snapshotted: false });
    await addHoldEvent(kvs, { id: '1001-v3-edited', caseId: 'acme', contentId: '1001', fromVersion: 2, toVersion: 3, at: '2026-12-05T00:00:00.000Z', kind: 'edited', actorAccountId: '712020:a1b2c3d4-0002-4000-8000-000000000002', snapshotted: true });

    // a case-team decision: its maker is named (plain display name) in the internal record only
    await addAudit(kvs, { caseId: 'acme', at: '2026-12-10T00:00:00.000Z', who: 'acc-teammember', what: 'decision', itemId: '2900', before: { decision: 'unreviewed' }, after: { decision: 'withhold' } });

    const { api, sent, titles } = fakeApi();
    let p = await buildPack('acme', 'acc-builder', { kvs, api, now: () => '2026-12-20T12:00:00.000Z' }, { spaceKey: 'ACME' });
    for (let i = 0; !p.done && i < 20; i++) p = await buildPack('acme', 'acc-builder', { kvs, api }, { cursor: p.cursor, spaceKey: 'ACME' });
    expect(p.done).toBe(true);

    const out = JSON.stringify(sent) + JSON.stringify(titles);
    // the pack really contains the disclosed text (subject data stays; labels are present)
    expect(out).toContain('Jordan Rivers');
    expect(out).toContain('█████ [third party]');
    expect(out).toContain('█████ [contact details]');

    const thirdParty = Object.values(key.files).flat().filter((e) => e.type.startsWith('tp_'));
    expect(thirdParty.length).toBeGreaterThan(90);
    const leaks: string[] = [];
    for (const e of thirdParty) {
      const esc = e.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // whole-word, case-sensitive ("a grace period" is not Grace Adeyemi)
      if (new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'u').test(out)) leaks.push(`${e.type}: ${e.text}`);
    }
    for (const n of key.knownPeople) if (out.includes(n)) leaks.push(`known person: ${n}`);
    expect(leaks).toEqual([]);
    // no account ids at all and no mentions (they would notify); the decider appears by name, only after the internal-record heading
    expect(out).not.toContain('712020:');
    expect(out).not.toContain('acc-');
    expect(out).not.toContain('"mention"');
    const blocks = sent.at(-1)!.content ?? [];
    const cut = blocks.findIndex((n) => n.type === 'heading' && adfText(n) === INTERNAL_HEADING);
    expect(cut).toBeGreaterThan(0);
    expect(JSON.stringify(blocks.slice(0, cut))).not.toContain('Terry Member');
    expect(JSON.stringify(blocks.slice(cut))).toContain('Terry Member on 2026-12-10');
    // no personal-space key, in any form (the CQL operator "text ~ " is fine)
    expect(out).not.toMatch(/~[A-Za-z0-9]/);
    for (const k of ['sam.patel', 'megan.doherty', 'a1b2c3d4-0002', 'grace.adeyemi', 'Grace Adeyemi', 'Megan Doherty', 'Kwame Mensah', 'Chris Walker', '07700 900123']) expect(out).not.toContain(k);
    expect(out).toContain('Version from the request date unavailable');
    expect(out).toContain('personal space');
  });
});
