import { describe, expect, it } from 'vitest';
import { caseProgress, deadlineSentence, type ProgressInput } from './progress';
import type { Deadline, ItemSummary } from './types';

const item = (o: Partial<ItemSummary> = {}): ItemSummary => ({
  contentId: 'c', type: 'page', title: 't', spaceKey: 'HR', reasons: [], pinnedVersion: 1, createdAfterRequest: false,
  decision: 'unreviewed', ambiguous: false, ambiguousConfirmed: false, specialHints: [], held: true, overrideCount: 0, ...o,
});
const base: ProgressInput = { searched: true, items: [], pendingProposals: 0, packBuilt: false, packStale: false, changes: { events: 0, gone: 0 }, closed: false };
const run = (o: Partial<ProgressInput>) => caseProgress({ ...base, ...o });

describe('caseProgress', () => {
  it('a fresh case starts at Search', () => {
    const p = run({ searched: false });
    expect(p.steps.Search.state).toBe('todo');
    expect(p.next).toEqual({ step: 'Search', label: 'Run the search' });
  });
  it('ambiguous items put Check first, with the count from the data', () => {
    const items = [item({ ambiguous: true }), item({ ambiguous: true }), item({ ambiguous: true }), item({ ambiguous: true, ambiguousConfirmed: true })];
    const p = run({ items });
    expect(p.steps.Check.state).toBe('attention');
    expect(p.next).toEqual({ step: 'Check', label: 'Check 3 ambiguous results' });
  });
  it('an ambiguous item withheld as not about this person no longer needs a check', () => {
    const p = run({ items: [item({ ambiguous: true, decision: 'withhold', withholdReason: 'not about subject' }), item({ decision: 'disclose' })] });
    expect(p.steps.Check.state).toBe('done');
    expect(p.next.step).not.toBe('Check');
  });
  it('unreviewed items without ambiguity point at Review', () => {
    const items = Array.from({ length: 12 }, () => item());
    const p = run({ items });
    expect(p.steps.Check.state).toBe('done');
    expect(p.steps.Review.state).toBe('in-progress');
    expect(p.next).toEqual({ step: 'Review', label: 'Review 12 results' });
  });
  it('everything decided and no pack: build it', () => {
    const p = run({ items: [item({ decision: 'disclose' }), item({ decision: 'withhold' })] });
    expect(p.steps.Review.state).toBe('done');
    expect(p.steps.Send.state).toBe('todo');
    expect(p.next).toEqual({ step: 'Send', label: 'Build the pack' });
  });
  it('a stale pack needs a rebuild and is never shown as done', () => {
    const p = run({ items: [item({ decision: 'disclose' })], packBuilt: true, packStale: true });
    expect(p.steps.Send.state).toBe('attention');
    expect(p.next).toEqual({ step: 'Send', label: 'Update the pack' });
  });
  it('an up-to-date pack is done', () => {
    const p = run({ items: [item({ decision: 'disclose' })], packBuilt: true });
    expect(p.steps.Send.state).toBe('done');
  });
  it('pages gone since the request flag Search whatever else is true', () => {
    const p = run({ items: [item({ decision: 'disclose' })], packBuilt: true, changes: { events: 2, gone: 1 } });
    expect(p.steps.Search.state).toBe('attention');
    const fresh = run({ searched: false, changes: { events: 1, gone: 1 } });
    expect(fresh.steps.Search.state).toBe('attention');
  });
  it('a closed case says so', () => {
    const p = run({ closed: true, items: [item()] });
    expect(p.next.label).toBe('Case closed');
  });
});

describe('deadlineSentence', () => {
  const d = (o: Partial<Deadline>): Deadline => ({ dueOn: '2027-01-02', finalDueOn: '2027-01-02', notifyExtensionBy: '2027-01-02', pausedDays: 0, ruleId: 'EU-ART12-3', notes: [], ...o });
  it('due in the future', () => { expect(deadlineSentence(d({}), '2026-12-16')).toBe('Due 2 Jan 2027, 17 days left'); });
  it('omits the year inside the current year', () => { expect(deadlineSentence(d({ dueOn: '2026-12-30', finalDueOn: '2026-12-30' }), '2026-12-16')).toBe('Due 30 Dec, 14 days left'); });
  it('due today', () => { expect(deadlineSentence(d({}), '2027-01-02')).toBe('Due today'); });
  it('overdue', () => { expect(deadlineSentence(d({}), '2027-01-05')).toBe('Overdue by 3 days'); });
  it('paused', () => { expect(deadlineSentence(d({ dueOn: '', finalDueOn: '' }), '2027-01-05')).toBe('Clock stopped'); });
  it('extended uses the final date', () => { expect(deadlineSentence(d({ finalDueOn: '2027-03-02' }), '2027-01-01')).toBe('Extended to 2 Mar, 60 days left'); });
});
