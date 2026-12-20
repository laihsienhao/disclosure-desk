import { describe, expect, it } from 'vitest';
import { addCalendarMonths, computeDeadline, daysLeft, ROLL_FORWARD_NOTE, rollForwardWeekend } from '../../src/engine/deadline';

const WEEKEND_NOTE = ROLL_FORWARD_NOTE;

describe('addCalendarMonths', () => {
  it('clamps to the last day of a shorter month', () => {
    expect(addCalendarMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addCalendarMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addCalendarMonths('2026-03-31', 1)).toBe('2026-04-30');
  });
  it('rolls over the year', () => {
    expect(addCalendarMonths('2026-12-01', 1)).toBe('2027-01-01');
  });
});

describe('computeDeadline', () => {
  it('UK basic', () => {
    const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false });
    expect(d.dueOn).toBe('2027-01-01');
    expect(d.ruleId).toBe('UK-ART12A');
    expect(d.notes).toContain(WEEKEND_NOTE);
  });
  it('UK clarification pause', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'clarification', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.pausedDays).toBe(5);
    expect(d.dueOn).toBe('2027-01-06');
  });
  it('UK open ID pause', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-05' }],
    });
    expect(d.dueOn).toBe('');
    expect(d.notes).toContain('Clock stopped: waiting for id');
  });
  it('EU ID pause', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.ruleId).toBe('EU-ART12-3');
    expect(d.pausedDays).toBe(5);
    expect(d.dueOn).toBe('2027-01-06');
    expect(d.notes).toContain(WEEKEND_NOTE);
  });
  it('EU clarification (Recital 63 specification request) pauses like ID', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'clarification', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.pausedDays).toBe(5);
    expect(d.dueOn).toBe('2027-01-06');
    expect(d.notes).not.toContain('EU: clarification does not pause the clock');
  });
  it('EU open clarification stops the clock', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'clarification', requestedOn: '2026-12-05' }],
    });
    expect(d.dueOn).toBe('');
    expect(d.notes).toContain('Clock stopped: waiting for clarification');
  });
  it('EU fee still does not pause', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'fee', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.pausedDays).toBe(0);
    expect(d.dueOn).toBe('2027-01-01');
    expect(d.notes).toContain('EU: fee does not pause the clock');
  });
  it('EU ID and clarification pauses add up', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-03' },
        { kind: 'clarification', requestedOn: '2026-12-07', receivedOn: '2026-12-08' },
      ],
    });
    expect(d.pausedDays).toBe(4);
    expect(d.dueOn).toBe('2027-01-05');
  });
  it('UK relevant time: ID requested on the day of receipt', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-09' }],
    });
    expect(d.dueOn).toBe('2027-01-11'); // 9 Jan is a Saturday
    expect(d.pausedDays).toBe(0);
    expect(d.notes).toContain('UK: one calendar month from the relevant time, 2026-12-09 (latest of receipt, ID and fee)');
  });
  it('UK relevant time: ID requested later counts from ID receipt, not a stopped clock', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.dueOn).toBe('2027-01-11');
  });
  it('UK relevant time: latest of ID and fee wins', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'fee', requestedOn: '2026-12-02', receivedOn: '2026-12-12' },
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
      ],
    });
    expect(d.dueOn).toBe('2027-01-12');
  });
  it('UK relevant time plus a clarification pause', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-15', receivedOn: '2026-12-19' },
      ],
    });
    expect(d.pausedDays).toBe(5);
    expect(d.dueOn).toBe('2027-01-14');
  });
  it('UK clarification answered by the relevant time adds nothing (1 Dec, ID + clarification 2-9 Dec -> 9 Jan, a Saturday, so 11 Jan)', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'clarification', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
      ],
    });
    expect(d.pausedDays).toBe(0);
    expect(d.dueOn).toBe('2027-01-11');
  });
  it('UK clarification straddling the relevant time counts only its days after it', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-05', receivedOn: '2026-12-12' },
      ],
    });
    expect(d.pausedDays).toBe(3); // 10, 11, 12 Dec
    expect(d.dueOn).toBe('2027-01-12');
  });
  it('UK clarification wholly after the relevant time is counted in full (unchanged)', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-15', receivedOn: '2026-12-19' },
      ],
    });
    expect(d.pausedDays).toBe(5);
    expect(d.dueOn).toBe('2027-01-14');
  });
  it('EU ID pause is unchanged by the UK relevant-time rule', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-09' }],
    });
    expect(d.pausedDays).toBe(9);
    expect(d.dueOn).toBe('2027-01-11'); // 10 Jan is a Sunday
  });
  it('UK ID received before the request date does not move the start back', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-10', extended: false,
      pauses: [{ kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-05' }],
    });
    expect(d.dueOn).toBe('2027-01-11'); // 10 Jan is a Sunday
  });
  it('extension', () => {
    const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: true });
    expect(d.dueOn).toBe('2027-01-01');
    expect(d.finalDueOn).toBe('2027-03-01');
    expect(d.notifyExtensionBy).toBe('2027-01-01');
  });
  it('EU extension notice is one month from receipt, not the paused due date', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2026-12-01', extended: true,
      pauses: [{ kind: 'id', requestedOn: '2026-12-05', receivedOn: '2026-12-09' }],
    });
    expect(d.dueOn).toBe('2027-01-06');
    expect(d.notifyExtensionBy).toBe('2027-01-01');
    expect(d.finalDueOn).toBe('2027-03-08'); // 6 Mar is a Saturday
  });
  it('UK extension notice is one month from the relevant time, without clarification days', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-02' },
        { kind: 'clarification', requestedOn: '2026-12-15', receivedOn: '2026-12-19' },
      ],
    });
    expect(d.dueOn).toBe('2027-01-07');
    expect(d.notifyExtensionBy).toBe('2027-01-02');
  });
  it('extension notice date is not rolled forward off a weekend', () => {
    // One month from 9 Dec is Sat 9 Jan: the due date rolls to Mon 11 Jan, the notice date does not.
    const d = computeDeadline({ regime: 'EU', receivedOn: '2026-12-09', pauses: [], extended: false });
    expect(d.dueOn).toBe('2027-01-11');
    expect(d.notifyExtensionBy).toBe('2027-01-09');
  });
});

describe('overlapping pauses', () => {
  it('EU ID and clarification open over the same days count once (01-05 to 01-10 is 6 days, not 12)', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2027-01-04', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2027-01-05', receivedOn: '2027-01-10' },
        { kind: 'clarification', requestedOn: '2027-01-05', receivedOn: '2027-01-10' },
      ],
    });
    expect(d.pausedDays).toBe(6);
    expect(d.dueOn).toBe('2027-02-10');
  });
  it('EU partial overlap counts the union of the days', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2027-01-04', extended: false,
      pauses: [
        { kind: 'clarification', requestedOn: '2027-01-08', receivedOn: '2027-01-12' },
        { kind: 'id', requestedOn: '2027-01-05', receivedOn: '2027-01-10' },
      ],
    });
    expect(d.pausedDays).toBe(8); // 5 to 12 Jan
    expect(d.dueOn).toBe('2027-02-12');
  });
  it('a pause inside another adds nothing; adjacent pauses add both', () => {
    const inside = computeDeadline({
      regime: 'EU', receivedOn: '2027-01-04', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2027-01-05', receivedOn: '2027-01-14' },
        { kind: 'clarification', requestedOn: '2027-01-07', receivedOn: '2027-01-09' },
      ],
    });
    expect(inside.pausedDays).toBe(10);
    const adjacent = computeDeadline({
      regime: 'EU', receivedOn: '2027-01-04', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2027-01-05', receivedOn: '2027-01-07' },
        { kind: 'clarification', requestedOn: '2027-01-08', receivedOn: '2027-01-09' },
      ],
    });
    expect(adjacent.pausedDays).toBe(5);
  });
  it('two overlapping UK clarification pauses count once', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'clarification', requestedOn: '2026-12-05', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-07', receivedOn: '2026-12-11' },
      ],
    });
    expect(d.pausedDays).toBe(7); // 5 to 11 Dec
    expect(d.dueOn).toBe('2027-01-08');
  });
  it('UK clarifications overlapping each other and the relevant time count only the shared days after it, once', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-02', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-05', receivedOn: '2026-12-12' },
        { kind: 'clarification', requestedOn: '2026-12-08', receivedOn: '2026-12-11' },
      ],
    });
    expect(d.pausedDays).toBe(3); // 10, 11, 12 Dec
    expect(d.dueOn).toBe('2027-01-12');
  });
});

describe('extension notice date while a pause is open', () => {
  it('EU: known while ID or clarification is open', () => {
    const d = computeDeadline({
      regime: 'EU', receivedOn: '2027-01-04', extended: false,
      pauses: [{ kind: 'clarification', requestedOn: '2027-01-05' }],
    });
    expect(d.dueOn).toBe('');
    expect(d.notifyExtensionBy).toBe('2027-02-04');
  });
  it('UK: known while only a clarification is open', () => {
    const d = computeDeadline({
      regime: 'UK', receivedOn: '2026-12-01', extended: false,
      pauses: [
        { kind: 'id', requestedOn: '2026-12-01', receivedOn: '2026-12-09' },
        { kind: 'clarification', requestedOn: '2026-12-15' },
      ],
    });
    expect(d.dueOn).toBe('');
    expect(d.notifyExtensionBy).toBe('2027-01-09');
  });
  it('UK: unknown while an ID or fee reply is awaited, because it moves the relevant time', () => {
    for (const kind of ['id', 'fee'] as const) {
      const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-01', extended: false, pauses: [{ kind, requestedOn: '2026-12-02' }] });
      expect(d.notifyExtensionBy).toBe('');
    }
  });
});

describe('weekend roll-forward', () => {
  it('moves a Saturday to Monday', () => {
    expect(rollForwardWeekend('2027-01-09')).toBe('2027-01-11');
  });
  it('moves a Sunday to Monday', () => {
    expect(rollForwardWeekend('2027-01-10')).toBe('2027-01-11');
  });
  it('leaves weekdays alone, including Friday and Monday', () => {
    expect(rollForwardWeekend('2027-01-08')).toBe('2027-01-08');
    expect(rollForwardWeekend('2027-01-11')).toBe('2027-01-11');
  });
  it('rolls across a month end', () => {
    expect(rollForwardWeekend('2027-01-31')).toBe('2027-02-01');
  });
  it('EU due date on a Saturday moves to Monday, with a note', () => {
    const d = computeDeadline({ regime: 'EU', receivedOn: '2026-12-09', pauses: [], extended: false });
    expect(d.dueOn).toBe('2027-01-11');
    expect(d.finalDueOn).toBe('2027-01-11');
    expect(d.notes).toContain('2027-01-09 is a Saturday, so the due date moves to 2027-01-11');
    expect(d.notes).toContain(WEEKEND_NOTE);
  });
  it('UK due date on a Sunday moves to Monday', () => {
    const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-10', pauses: [], extended: false });
    expect(d.dueOn).toBe('2027-01-11');
    expect(d.notes).toContain('2027-01-10 is a Sunday, so the due date moves to 2027-01-11');
  });
  it('a weekday due date gets no move note', () => {
    const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false });
    expect(d.dueOn).toBe('2027-01-01');
    expect(d.notes.some((n) => n.includes(' is a '))).toBe(false);
  });
  it('extended date runs from the unrolled due date, then rolls', () => {
    // One month from 9 Dec is Sat 9 Jan (due Mon 11 Jan); two more months from 9 Jan is Tue 9 Mar.
    const d = computeDeadline({ regime: 'EU', receivedOn: '2026-12-09', pauses: [], extended: true });
    expect(d.finalDueOn).toBe('2027-03-09');
  });
  it('extended date on a weekend rolls forward with its own note', () => {
    // One month from 6 Dec is Wed 6 Jan; two more months is Sat 6 Mar, so Mon 8 Mar.
    const d = computeDeadline({ regime: 'UK', receivedOn: '2026-12-06', pauses: [], extended: true });
    expect(d.dueOn).toBe('2027-01-06');
    expect(d.finalDueOn).toBe('2027-03-08');
    expect(d.notes).toContain('2027-03-06 is a Saturday, so the extended date moves to 2027-03-08');
  });
});

describe('daysLeft', () => {
  it('counts days and goes negative when overdue', () => {
    expect(daysLeft('2027-01-01', '2026-12-14')).toBe(18);
    expect(daysLeft('2026-12-01', '2026-12-14')).toBe(-13);
  });
});
