import { describe, it, expect } from 'vitest';
import { dueState, extensionNoticeText, isDueSoon, retentionNote, ruleText } from './due';

describe('dueState', () => {
  it('green above 7 days, amber at 7 or fewer, red when overdue, stopped when the clock is paused', () => {
    expect(dueState('2027-01-20', '2027-01-01')).toMatchObject({ tone: 'success', days: 19 });
    expect(dueState('2027-01-08', '2027-01-01')).toMatchObject({ tone: 'moved', days: 7 });
    expect(dueState('2027-01-01', '2027-01-01')).toMatchObject({ tone: 'moved', days: 0, label: 'Due today' });
    expect(dueState('2026-12-30', '2027-01-01')).toMatchObject({ tone: 'removed', days: -2, label: 'Overdue 2 days' });
    expect(dueState('', '2027-01-01')).toEqual({ tone: 'default', label: 'Clock stopped' });
  });
});

describe('isDueSoon (case list tile, same UTC rule as the chips)', () => {
  it('counts amber and red chips, not green or stopped ones', () => {
    expect(isDueSoon('2027-01-08', '2027-01-01')).toBe(true);
    expect(isDueSoon('2026-12-30', '2027-01-01')).toBe(true);
    expect(isDueSoon('2027-01-09', '2027-01-01')).toBe(false);
    expect(isDueSoon('', '2027-01-01')).toBe(false);
  });
});

describe('ruleText', () => {
  it('names the rule applied with its citation', () => {
    expect(ruleText('UK-ART12A')).toBe('Rule: UK GDPR Art. 12A, one calendar month from the relevant time (latest of receipt, ID and fee)');
    expect(ruleText('EU-ART12-3')).toBe('Rule: GDPR Art. 12(3), one month from receipt');
  });
});

describe('retentionNote', () => {
  it('matches the clean-up rule: kept N days, deleted after that by the daily job', () => {
    expect(retentionNote(30)).toBe('Case data is kept for 30 days after closing. The pack page stays in Confluence.');
    expect(retentionNote(1)).toBe('Case data is kept for 1 day after closing. The pack page stays in Confluence.');
  });
});

describe('extensionNoticeText', () => {
  const eu = { notifyExtensionBy: '2027-02-04', finalDueOn: '2027-04-01', ruleId: 'EU-ART12-3' as const };
  it('gives the notice date while it is still ahead', () => {
    expect(extensionNoticeText(eu, false, '2027-01-10')).toBe('If you extend, tell the requester why by 2027-02-04, one month from receipt.');
    expect(extensionNoticeText({ ...eu, ruleId: 'UK-ART12A' }, true, '2027-01-10')).toBe('Extended to 2027-04-01. Tell the requester why by 2027-02-04, one month from the relevant time.');
  });
  it('says plainly when the notice date has passed', () => {
    expect(extensionNoticeText(eu, false, '2027-03-01')).toBe('The date to tell the requester about an extension, 2027-02-04 (one month from receipt), has passed. Get advice before you extend.');
    expect(extensionNoticeText(eu, true, '2027-03-01')).toMatch(/^Extended to 2027-04-01\. The date to tell the requester why, 2027-02-04 \(one month from receipt\), has passed\./);
  });
  it('shows the notice date while a pause is open if it is known, and falls back when it is not', () => {
    expect(extensionNoticeText({ ...eu, finalDueOn: '' }, false, '2027-01-10')).toBe('If you extend, tell the requester why by 2027-02-04, one month from receipt.');
    expect(extensionNoticeText({ notifyExtensionBy: '', finalDueOn: '', ruleId: 'UK-ART12A' }, false, '2027-01-10')).toBe('You can extend once the clock is running.');
    expect(extensionNoticeText({ notifyExtensionBy: '', finalDueOn: '', ruleId: 'UK-ART12A' }, true, '2027-01-10')).toBe('Extended to a date to be set.');
  });
});
