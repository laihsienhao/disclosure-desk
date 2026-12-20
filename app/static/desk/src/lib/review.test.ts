import { describe, it, expect } from 'vitest';
import { excerpt, keyCommand, moveSelection, discloseBlockers, filterItems, isOpenAmbiguity, withholdValue, withheldNote } from './review';
import type { ItemSummary, ItemViewResult, Proposal } from './types';

const target = (tagName: string, extra: Partial<{ isContentEditable: boolean; role: string | null; type: string }> = {}) =>
  ({ tagName, type: extra.type, isContentEditable: extra.isContentEditable ?? false, getAttribute: (n: string) => (n === 'role' ? extra.role ?? null : null) });
const key = (k: string, t = target('DIV'), mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) =>
  keyCommand({ key: k, target: t, ctrlKey: false, metaKey: false, altKey: false, ...mods });

describe('keyCommand', () => {
  it('maps j/k/d/w/n/u/a/r to review commands', () => {
    expect(['j', 'k', 'd', 'w', 'n', 'u', 'a', 'r'].map((k) => key(k))).toEqual(['next', 'prev', 'disclose', 'withhold', 'notThisPerson', 'undo', 'accept', 'reject']);
    expect(key('J')).toBe('next');
    expect(key('x')).toBeUndefined();
  });

  it('never fires while focus is in an input, textarea, select, editable or combobox', () => {
    expect(key('j', target('INPUT'))).toBeUndefined();
    expect(key('d', target('TEXTAREA'))).toBeUndefined();
    expect(key('w', target('SELECT'))).toBeUndefined();
    expect(key('u', target('DIV', { isContentEditable: true }))).toBeUndefined();
    expect(key('k', target('DIV', { role: 'combobox' }))).toBeUndefined();
    expect(key('k', target('DIV', { role: 'textbox' }))).toBeUndefined();
  });

  it('still fires on checkbox and radio inputs (toggles), which take no typing', () => {
    expect(key('j', target('INPUT', { type: 'checkbox' }))).toBe('next');
    expect(key('d', target('INPUT', { type: 'radio' }))).toBe('disclose');
    expect(key('d', target('INPUT', { type: 'text' }))).toBeUndefined();
    expect(key('d', target('INPUT', { type: 'date' }))).toBeUndefined();
  });

  it('ignores modified keys (browser and Confluence shortcuts)', () => {
    expect(key('d', target('DIV'), { metaKey: true })).toBeUndefined();
    expect(key('j', target('DIV'), { ctrlKey: true })).toBeUndefined();
    expect(key('r', target('DIV'), { altKey: true })).toBeUndefined();
  });
});

describe('moveSelection', () => {
  const ids = ['a', 'b', 'c'];
  it('moves and clamps at the ends; selects the first item when none is selected', () => {
    expect(moveSelection(ids, undefined, 1)).toBe('a');
    expect(moveSelection(ids, 'a', 1)).toBe('b');
    expect(moveSelection(ids, 'c', 1)).toBe('c');
    expect(moveSelection(ids, 'a', -1)).toBe('a');
    expect(moveSelection(ids, 'gone', -1)).toBe('a');
    expect(moveSelection([], 'a', 1)).toBeUndefined();
  });
});

const summary = (extra: Partial<ItemSummary> = {}): ItemSummary => ({
  contentId: '1', type: 'page', title: 'T', spaceKey: 'HR', reasons: ['mentioned'], pinnedVersion: 2, createdAfterRequest: false,
  decision: 'unreviewed', ambiguous: false, ambiguousConfirmed: false, specialHints: [], held: false, overrideCount: 0, ...extra,
});
const view = (extra: Record<string, unknown> = {}): ItemViewResult => ({
  item: { ambiguousConfirmed: false } as never, flat: { text: 'Jordan met Sam', mentions: [] }, redact: [], spans: [],
  deadline: {} as never, staleOverrides: [], textSource: 'pinned', ...extra,
} as ItemViewResult);

describe('discloseBlockers (shown before Disclose)', () => {
  it('allows a clean, loaded item', () => {
    expect(discloseBlockers(summary(), view())).toEqual({ blockers: [], needsConfirm: false });
  });
  it('lists every reason: unresolved, peopleIncomplete, stale overrides, ambiguity, unreadable text', () => {
    const r = discloseBlockers(
      summary({ unresolved: 'matched by search, no highlight found', ambiguous: true }),
      view({ unresolved: 'matched by search, no highlight found', peopleIncomplete: true, staleOverrides: [{ start: 0, end: 3, action: 'reveal' }] }),
    );
    expect(r.needsConfirm).toBe(true);
    expect(r.blockers.join('\n')).toMatch(/matched by search, no highlight found/);
    expect(r.blockers.join('\n')).toMatch(/run the search again/i);
    expect(r.blockers.join('\n')).toMatch(/1 manual redaction/);
    expect(r.blockers.join('\n')).toMatch(/resolve it on Check first/i);
  });
  it('ambiguity from the current spans counts, and confirmation clears it', () => {
    const v = view({ spans: [{ start: 0, end: 6, type: 'subject_ambiguous' }] });
    expect(discloseBlockers(summary(), v).needsConfirm).toBe(true);
    expect(discloseBlockers(summary({ ambiguousConfirmed: true }), view({ item: { ambiguousConfirmed: true }, spans: [{ start: 0, end: 6, type: 'subject_ambiguous' }] })).needsConfirm).toBe(false);
  });
  it('not visible to the reader, or no text, blocks', () => {
    expect(discloseBlockers(summary(), { notVisible: true, item: {} as never }).blockers[0]).toMatch(/cannot open this page/i);
    expect(discloseBlockers(summary(), view({ textSource: 'none', textError: 'HTTP 500' })).blockers[0]).toMatch(/HTTP 500/);
    expect(discloseBlockers(summary(), undefined).blockers[0]).toMatch(/loading/i);
  });
});

describe('filterItems', () => {
  const items = [
    summary({ contentId: '1' }),
    summary({ contentId: '2', ambiguous: true }),
    summary({ contentId: '3', decision: 'withhold', withholdReason: 'negotiations' }),
    summary({ contentId: '4', decision: 'disclose' }),
  ];
  const props: Proposal[] = [{ caseId: 'c', id: 'p', kind: 'not-subject', itemId: '4', payload: {}, byAccountId: 'rovo', at: 'x', status: 'pending' }];
  it('filters by the Review filters', () => {
    expect(filterItems(items, 'all', props).map((i) => i.contentId)).toEqual(['1', '2', '3', '4']);
    expect(filterItems(items, 'unreviewed', props).map((i) => i.contentId)).toEqual(['1', '2']);
    expect(filterItems(items, 'ambiguous', props).map((i) => i.contentId)).toEqual(['2']);
    expect(filterItems(items, 'withheld', props).map((i) => i.contentId)).toEqual(['3']);
    expect(filterItems(items, 'proposals', props).map((i) => i.contentId)).toEqual(['4']);
  });
  it('a withheld ambiguous item (e.g. a not-subject accept) leaves the Ambiguous filter without being confirmed', () => {
    const decoy = summary({ contentId: '5', ambiguous: true, decision: 'withhold', withholdReason: 'not about subject' });
    expect(filterItems([...items, decoy], 'ambiguous', props).map((i) => i.contentId)).toEqual(['2']);
    expect(isOpenAmbiguity(decoy)).toBe(false);
    expect(isOpenAmbiguity(summary({ ambiguous: true }))).toBe(true);
    expect(isOpenAmbiguity(summary({ ambiguous: true, ambiguousConfirmed: true }))).toBe(false);
  });
});

describe('withholdValue', () => {
  it('builds the reason string the resolver accepts', () => {
    expect(withholdValue('legal privilege', '')).toBe('legal privilege');
    expect(withholdValue('other', '  board minutes ')).toBe('other:board minutes');
    expect(withholdValue('member-state exemption', 'BDSG s.34')).toBe('member-state exemption:BDSG s.34');
    expect(withholdValue('other', '  ')).toBeUndefined();
    expect(withholdValue('', '')).toBeUndefined();
  });
});

describe('n and typing', () => {
  it('n does nothing while typing in a field', () => {
    expect(key('n', target('INPUT', { type: 'text' }))).toBeUndefined();
    expect(key('n', target('TEXTAREA'))).toBeUndefined();
  });
});

describe('excerpt', () => {
  const text = 'a'.repeat(200) + 'Jordan' + 'b'.repeat(200);
  it('keeps the span and clamps a redaction cut by the window', () => {
    const e = excerpt(text, [{ start: 200, end: 206 }], [{ start: 100, end: 150 }, { start: 100, end: 230 }], { start: 200, end: 206 }, 20);
    expect(e.text.startsWith('...')).toBe(true);
    expect(e.spans).toEqual([{ start: 3 + 20, end: 3 + 26 }]);
    expect(e.redact).toEqual([{ start: 3, end: 3 + 46 }]);
    expect(e.text.slice(e.spans[0]!.start, e.spans[0]!.end)).toBe('Jordan');
  });
});

describe('withheldNote', () => {
  it('shows a label, not the stored value, and what the requester sees for Other', () => {
    expect(withheldNote('legal privilege')).toBe('Withheld: Legal privilege');
    expect(withheldNote('member-state exemption:BDSG s.34')).toBe('Withheld: Member-state exemption: BDSG s.34');
    expect(withheldNote('other:waiting on HR')).toBe('Withheld: Other: waiting on HR. The requester sees: Other');
    expect(withheldNote('other:waiting on HR', ' third-party confidentiality ')).toBe('Withheld: Other: waiting on HR. The requester sees: Other: third-party confidentiality');
    expect(withheldNote('not about subject')).toBe('Withheld: not about this person');
    expect(withheldNote(undefined)).toBe('Withheld: no reason recorded');
  });
});
