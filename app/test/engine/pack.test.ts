import { describe, it, expect } from 'vitest';
import { buildPackAdf, adfText, ART15_CHECKLIST, DISCLAIMER, INTERNAL_HEADING, REQUESTER_HEADING, type PackInput } from '../../src/engine/pack';
import type { AdfNode } from '../../src/engine/types';
import { ATTACHMENTS_NOTE } from '../../src/engine/cql';
import type { Case, HoldEvent, Item } from '../../src/store/types';

const kase: Case = {
  id: 'c1', ownerAccountId: 'acc-owner', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' },
  regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, status: 'reviewing', policy: { discloseStaffNames: false }, packStale: false, createdAt: '2026-12-01T00:00:00.000Z',
};
const item = (over: Partial<Item> = {}): Item => ({ caseId: 'c1', contentId: '100', type: 'page', spaceKey: 'HR', title: 'One to one', pinnedVersion: 2, createdAfterRequest: false, reasons: ['mentioned'], spans: [], overrides: [], decision: 'disclose', ambiguousConfirmed: false, specialHints: [], ...over });
const hold = (over: Partial<HoldEvent>): HoldEvent => ({ caseId: 'c1', id: 'h', contentId: '100', fromVersion: 2, at: '2026-12-05T10:00:00.000Z', kind: 'edited', snapshotted: true, ...over });

const input = (over: Partial<PackInput> = {}): PackInput => ({
  case: kase,
  disclosed: [{ item: item(), redactedText: 'Jordan Rivers met █████ [third party].\nCall █████ [contact details].', sourceUrl: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=100', pinnedWhen: '2026-11-20' }],
  withheld: [{ item: item({ contentId: '200', title: 'Advice from counsel', decision: 'withhold', withholdReason: 'legal privilege' }), sourceUrl: 'https://x.atlassian.net/wiki/pages/viewpage.action?pageId=200' }],
  unavailable: [],
  runs: [{ caseId: 'c1', id: 'r1', at: '2026-12-02T09:00:00.000Z', byAccountId: 'acc-staff', queries: [{ cql: 'mention = "acc-subj"', hits: 3 }, { cql: 'text ~ "Jordan Rivers"', hits: 2000, capped: true }], newItems: 4, coverage: { searchedSpaces: ['HR', 'ENG'], gapSpaces: ['FIN'], outOfScope: [{ space: 'LEGAL', reason: 'agreed with the subject' }] } }],
  holds: [],
  generatedAt: '2026-12-20T12:00:00.000Z',
  ...over,
});

const headings = (doc: AdfNode, level: number) => (doc.content ?? []).filter((n) => n.type === 'heading' && n.attrs?.level === level).map((n) => adfText(n));
/** Text of the blocks between the level-2 heading `name` and the next level-2 heading. */
function section(doc: AdfNode, name: string): string {
  const blocks = doc.content ?? [];
  const start = blocks.findIndex((n) => n.type === 'heading' && n.attrs?.level === 2 && adfText(n) === name);
  if (start < 0) throw new Error(`no section ${name}`);
  const out: string[] = [];
  for (let i = start + 1; i < blocks.length; i++) {
    const n = blocks[i]!;
    if (n.type === 'heading' && n.attrs?.level === 2) break;
    out.push(adfText(n));
  }
  return out.join('\n');
}
/** The blocks before the internal-record heading: the part that is sent to the requester. */
function requesterPart(doc: AdfNode): AdfNode[] {
  const blocks = doc.content ?? [];
  const cut = blocks.findIndex((n) => n.type === 'heading' && adfText(n) === INTERNAL_HEADING);
  if (cut < 0) throw new Error('no internal record heading');
  return blocks.slice(0, cut);
}
const links = (n: AdfNode): string[] => [
  ...((n as { marks?: { type: string; attrs?: { href?: string } }[] }).marks ?? []).filter((m) => m.type === 'link').map((m) => m.attrs!.href!),
  ...(n.content ?? []).flatMap(links),
];

/** Every node must be valid enough for Confluence: no empty text nodes, doc version 1. */
function assertValidAdf(n: AdfNode): void {
  if (n.type === 'text') expect(n.text && n.text.length > 0).toBe(true);
  for (const c of n.content ?? []) assertValidAdf(c);
}

describe('buildPackAdf', () => {
  it('has the requester part, then the internal record, as a version-1 ADF doc', () => {
    const doc = buildPackAdf(input());
    expect(doc.type).toBe('doc');
    expect((doc as unknown as { version: number }).version).toBe(1);
    expect(headings(doc, 1)).toEqual([REQUESTER_HEADING, INTERNAL_HEADING]);
    expect(INTERNAL_HEADING).toBe('Internal record (remove before sending)');
    expect(headings(doc, 2)).toEqual(['Cover letter', 'Your data', 'Information withheld', 'How we searched', 'Changes since the request', 'Decisions', 'Disclaimer']);
    // a divider and a warning panel mark the boundary
    const blocks = doc.content ?? [];
    const cut = blocks.findIndex((n) => n.type === 'heading' && adfText(n) === INTERNAL_HEADING);
    expect(blocks[cut - 1]!.type).toBe('rule');
    expect(blocks[cut + 1]).toMatchObject({ type: 'panel', attrs: { panelType: 'warning' } });
    assertValidAdf(doc);
  });

  it('the requester part holds none of the internal record: no queries, spaces, source links, editors, deciders, free-text reasons or disclaimer', () => {
    const doc = buildPackAdf(input({
      withheld: [{ item: item({ contentId: '200', title: 'Advice from counsel', decision: 'withhold', withholdReason: 'other:as the retro page says, "Sam was furious"' }), sourceUrl: 'https://x/wiki/pages/viewpage.action?pageId=200' }],
      holds: [hold({ id: 'a', toVersion: 3, actorAccountId: 'acc-editor' })],
      decisions: [{ contentId: '100', byName: 'Dee Cider', at: '2026-12-10T10:00:00.000Z' }, { contentId: '200', byName: 'Dee Cider', at: '2026-12-11T10:00:00.000Z' }],
    }));
    const part = requesterPart(doc);
    const txt = part.map(adfText).join('\n');
    const raw = JSON.stringify(part);
    expect(txt).toContain('Jordan Rivers met');
    expect(txt).not.toContain('Advice from counsel');
    expect(txt).toContain('Other');
    for (const s of ['mention = ', 'text ~', 'HR', 'ENG', 'FIN', 'LEGAL', 'agreed with the subject', ATTACHMENTS_NOTE, 'v2 → v3', 'Sam was furious', 'retro page', DISCLAIMER]) expect(txt).not.toContain(s);
    for (const s of ['acc-editor', 'Dee Cider', 'acc-staff', 'viewpage.action', '"mention"']) expect(raw).not.toContain(s);
    expect(links({ type: 'doc', content: part })).toEqual([]);
    // the internal record has them
    expect(section(doc, 'Decisions')).toContain('Dee Cider on 2026-12-10');
    expect(section(doc, 'Decisions')).toContain('Other: as the retro page says');
    expect(JSON.stringify(doc)).not.toContain('acc-editor');
    // no mention nodes anywhere: publishing must not notify anyone
    expect(JSON.stringify(doc)).not.toContain('"mention"');
  });

  it('decisions: every item with its decision, full reason, decider and source; "not recorded" without an audit entry', () => {
    const doc = buildPackAdf(input({ decisions: [{ contentId: '200', byName: 'Dee Cider', at: '2026-12-11T10:00:00.000Z' }] }));
    const s = section(doc, 'Decisions');
    expect(s).toContain('Advice from counsel');
    expect(s).toContain('Withhold');
    expect(s).toContain('legal privilege');
    expect(s).toContain('Dee Cider on 2026-12-11');
    expect(s).toContain('One to one');
    expect(s).toContain('not recorded');
    expect(links(doc)).toContain('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=100');
  });

  it('cover letter: the accepted text, else a blank template; the disclaimer is verbatim and makes no compliance claim', () => {
    const withLetter = buildPackAdf(input({ coverLetter: 'Dear Jordan,\n\nPlease find enclosed.' }));
    expect(section(withLetter, 'Cover letter')).toContain('Dear Jordan,');
    expect(section(withLetter, 'Cover letter')).toContain('Please find enclosed.');
    const blank = buildPackAdf(input());
    expect(section(blank, 'Cover letter').length).toBeGreaterThan(0);
    expect(section(blank, 'Disclaimer')).toBe(DISCLAIMER);
    expect(DISCLAIMER).toBe('This app does not give legal advice.');
    expect(JSON.stringify(blank)).not.toMatch(/\bcomplian(t|ce)\b/i);
  });

  it('the blank template carries every Art. 15(1) heading (a)-(h) as a bracketed placeholder', () => {
    const s = section(buildPackAdf(input()), 'Cover letter');
    expect(ART15_CHECKLIST).toHaveLength(8);
    for (const line of ART15_CHECKLIST) expect(s).toContain(`[${line}: ...]`);
  });

  it('disclosed items: title, pinned version and date, and the redacted text as given', () => {
    const doc = buildPackAdf(input());
    const s = section(doc, 'Your data');
    expect(s).toContain('One to one');
    expect(s).toContain('v2');
    expect(s).toContain('2026-11-20');
    expect(s).toContain('Jordan Rivers met █████ [third party].');
    expect(s).toContain('Call █████ [contact details].');
  });

  it('a page created after the request says so and never calls its later version the request-date version', () => {
    const late = item({ contentId: '300', title: 'Later notes', pinnedVersion: 1, createdAfterRequest: true });
    const s = section(buildPackAdf(input({ disclosed: [{ item: late, redactedText: 'x', sourceUrl: 'https://x/300', pinnedWhen: '2026-12-10' }] })), 'Your data');
    expect(s).toContain('created after the request; version found by the search: v1 (2026-12-10)');
    expect(s).not.toContain('version on the request date');
    expect(s).toContain('if it was created later, as the search found it');
    const before = section(buildPackAdf(input()), 'Your data');
    expect(before).toContain('version on the request date: v2 (2026-11-20)');
    expect(before).not.toContain('created later');
  });

  it('withheld section: counts by reason, no titles, no content text; "not about subject" items are left out', () => {
    const doc = buildPackAdf(input({ withheld: [
      { item: item({ contentId: '200', title: 'Advice from counsel', decision: 'withhold', withholdReason: 'legal privilege', spans: [{ start: 0, end: 5, type: 'tp_name' }] }), sourceUrl: 'https://x/wiki/pages/viewpage.action?pageId=200' },
      { item: item({ contentId: '201', title: 'Second opinion', decision: 'withhold', withholdReason: 'legal privilege' }), sourceUrl: 'u' },
      { item: item({ contentId: '202', title: 'Finance forecast', decision: 'withhold', withholdReason: 'not about subject' }), sourceUrl: 'v' },
    ] }));
    const s = section(doc, 'Information withheld');
    expect(s).toContain('We withheld 2 items');
    expect(s).toContain('Legal privilege');
    expect(s).toContain('2');
    for (const t of ['Advice from counsel', 'Second opinion', 'Finance forecast', 'Not about you']) expect(s).not.toContain(t);
    // the internal record still lists every withheld item by title
    for (const t of ['Advice from counsel', 'Second opinion', 'Finance forecast']) expect(section(doc, 'Decisions')).toContain(t);
    // only disclosed text appears, and only in its own section
    expect(s).not.toContain('Jordan Rivers met');
    expect(section(doc, 'Changes since the request')).not.toContain('Jordan Rivers met');
  });

  it('withheld reasons: the requester sees "Other" for staff free text and the exemption for member-state reasons; the internal record has the full text', () => {
    const doc = buildPackAdf(input({ withheld: [
      { item: item({ contentId: '201', title: 'X', decision: 'withhold', withholdReason: 'other:client request' }), sourceUrl: 'u' },
      { item: item({ contentId: '202', title: 'Y', decision: 'withhold', withholdReason: 'member-state exemption:Section 7 of the Act' }), sourceUrl: 'v' },
    ] }));
    const s = section(doc, 'Information withheld');
    expect(s).toContain('Other');
    expect(s).not.toContain('client request');
    expect(s).toContain('Member-state exemption: Section 7 of the Act');
    expect(section(doc, 'Decisions')).toContain('Other: client request');
  });

  it('an "other" withhold with a requester-facing reason shows that reason to the requester; the internal text stays in Decisions', () => {
    const doc = buildPackAdf(input({ withheld: [
      { item: item({ contentId: '201', title: 'X', decision: 'withhold', withholdReason: 'other:per the retro page, Sam said no', requesterReason: 'commercially confidential' }), sourceUrl: 'u' },
    ] }));
    const s = section(doc, 'Information withheld');
    expect(s).toContain('Other: commercially confidential');
    expect(s).not.toContain('retro page');
    expect(section(doc, 'Decisions')).toContain('Other: per the retro page, Sam said no (the requester sees: commercially confidential)');
  });

  it('unavailable items show a fixed line to the requester; the technical reason is in Decisions', () => {
    const doc = buildPackAdf(input({ disclosed: [], unavailable: [{ item: item({ contentId: '300', title: 'Purged page' }), reason: 'deleted', sourceUrl: 'https://x/wiki/pages/viewpage.action?pageId=300' }] }));
    const s = section(doc, 'Your data');
    expect(s).toContain('Purged page');
    expect(s).toContain('Version from the request date unavailable: it no longer exists');
    expect(s).not.toContain('deleted');
    expect(section(doc, 'Decisions')).toContain('request-date version unavailable: deleted');
  });

  it('search log and coverage: each query with its hit count and cap, spaces searched, gaps and out-of-scope reasons; no staff account ids', () => {
    const doc = buildPackAdf(input());
    const s = section(doc, 'How we searched');
    expect(s).toContain('mention = "acc-subj"');
    expect(s).toContain('2000');
    expect(s).toMatch(/more results exist/i);
    expect(s).toContain('HR');
    expect(s).toContain('FIN');
    expect(s).toContain('LEGAL');
    expect(s).toContain('agreed with the subject');
    expect(JSON.stringify(doc)).not.toContain('acc-staff');
  });

  it('search log states once that attachments were not searched or read, even for runs logged before the note existed ', () => {
    const base = input();
    const withNote = { ...base, runs: base.runs.map((r) => ({ ...r, note: `${r.note ?? ''} ${ATTACHMENTS_NOTE}`.trim() })) };
    for (const inp of [base, withNote, { ...base, runs: [] }]) {
      const s = section(buildPackAdf(inp), 'How we searched');
      expect(s.split(ATTACHMENTS_NOTE).length - 1).toBe(1);
    }
  });

  it('hold events: sorted by toVersion per item, "from" = previous event\'s "to" (stored fromVersion ignored), gone events last; no actor ids', () => {
    const holds = [
      // arrived out of order and overlapping: stored fromVersion values are wrong on purpose
      hold({ id: 'a', toVersion: 5, fromVersion: 2, at: '2026-12-06T10:00:00.000Z', actorAccountId: 'acc-editor' }),
      hold({ id: 'b', toVersion: 3, fromVersion: 2, at: '2026-12-07T10:00:00.000Z', kind: 'detected-on-load' }),
      hold({ id: 'c', kind: 'trashed', toVersion: undefined, at: '2026-12-08T10:00:00.000Z' }),
    ];
    const doc = buildPackAdf(input({ holds }));
    const s = section(doc, 'Changes since the request');
    expect(s).toContain('One to one');
    const lines = s.split('\n').filter((l) => /v\d+ → v\d+|Trashed/.test(l));
    expect(lines[0]).toMatch(/v2 → v3/);
    expect(lines[1]).toMatch(/v3 → v5/);
    expect(lines[2]).toMatch(/Trashed/);
    expect(s).toContain('2026-12-06');
    expect(JSON.stringify(doc)).not.toContain('acc-editor');
  });

  it('no changes: says so', () => {
    expect(section(buildPackAdf(input()), 'Changes since the request')).toMatch(/nothing changed after the request/i);
  });

  it('personal spaces (~key) never appear: lists become a count; note, CQL and out-of-scope spaces are masked', () => {
    const doc = buildPackAdf(input({ runs: [{
      caseId: 'c1', id: 'r1', at: '2026-12-02T09:00:00.000Z', byAccountId: 'x',
      queries: [{ cql: 'text ~ "Jordan" AND space in ("HR","~712020:abc-def","~sam.patel") AND type in (page, blogpost, comment)', hits: 4 }],
      newItems: 1,
      note: 'First-name search limited to spaces where full-name, alias, email or ID searches found hits (HR, ~712020:abc-def, ~sam.patel).',
      coverage: { searchedSpaces: ['HR', '~712020:abc-def', '~sam.patel', '~priya'], gapSpaces: ['FIN', '~lucy.tran'], outOfScope: [{ space: '~marcus', reason: 'personal' }] },
    }] }));
    const s = section(doc, 'How we searched');
    const all = JSON.stringify(doc);
    for (const k of ['712020:abc-def', 'sam.patel', '~priya', 'lucy.tran', '~marcus']) expect(all).not.toContain(k);
    expect(all).not.toMatch(/~[A-Za-z0-9]/);
    expect(s).toContain('HR, 3 personal spaces');
    expect(s).toContain('FIN, 1 personal space');
    expect(s).toContain('text ~ "Jordan"'); // the CQL operator survives
    expect(s).toContain('[personal space]');
  });
});


describe('buildPackAdf: withheld summary', () => {
  it('only "not about subject" withholds: the requester sees "Nothing has been withheld."', () => {
    const doc = buildPackAdf(input({ withheld: [{ item: item({ contentId: '202', title: 'Finance forecast', decision: 'withhold', withholdReason: 'not about subject' }), sourceUrl: 'v' }] }));
    expect(section(doc, 'Information withheld')).toContain('Nothing has been withheld.');
  });
});
