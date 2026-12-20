import type { Deadline, DeadlineInput, Pause, Regime } from './types';

const DAY_MS = 86_400_000;

export const ROLL_FORWARD_NOTE =
  'A due date on a weekend moves to the next Monday. Public holidays are not counted, so check your local ones';

function parse(iso: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`Invalid ISO date: ${iso}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Same date `months` later; clamps to the last day of the target month. */
export function addCalendarMonths(isoDate: string, months: number): string {
  const d = parse(isoDate);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return fmt(target);
}

function addDays(isoDate: string, days: number): string {
  return fmt(new Date(parse(isoDate).getTime() + days * DAY_MS));
}

/** Whole days from `today` to `dueOn`; negative when overdue. */
export function daysLeft(dueOn: string, today: string): number {
  return Math.round((parse(dueOn).getTime() - parse(today).getTime()) / DAY_MS);
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * A last day on a Saturday or Sunday moves to the next Monday (EDPB Guidelines 01/2022 para 161 for
 * the EU; ICO guidance for the UK). Public holidays vary by country and region, so they are not counted.
 */
export function rollForwardWeekend(isoDate: string): string {
  const day = parse(isoDate).getUTCDay();
  if (day === 6) return addDays(isoDate, 2);
  if (day === 0) return addDays(isoDate, 1);
  return isoDate;
}

function weekdayName(isoDate: string): string {
  return DAY_NAMES[parse(isoDate).getUTCDay()]!;
}

/**
 * EU: identity checks and requests to specify the request (Recital 63) suspend the clock (EDPB
 * Guidelines 01/2022 para 159); a fee does not. UK: every kind stops it, see setsRelevantTime.
 */
/** Days covered by inclusive [from, to] ranges, counting a day shared by overlapping or adjacent ranges once. */
function mergedDays(ranges: [string, string][]): number {
  const sorted = [...ranges].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let total = 0;
  let cur: [string, string] | undefined;
  for (const [from, to] of sorted) {
    if (cur && from <= addDays(cur[1], 1)) {
      if (to > cur[1]) cur[1] = to;
      continue;
    }
    if (cur) total += daysLeft(cur[1], cur[0]) + 1;
    cur = [from, to];
  }
  if (cur) total += daysLeft(cur[1], cur[0]) + 1;
  return total;
}

function pausesClock(regime: Regime, kind: Pause['kind']): boolean {
  return regime === 'UK' ? true : kind === 'id' || kind === 'clarification';
}

/**
 * UK id and fee set the "relevant time" (UK GDPR Art. 12A): the month runs from the
 * latest of receipt, receipt of the requested ID and receipt of the fee. Only UK clarification
 * stops the clock. EU: ID and clarification pauses add the days they were open.
 */
function setsRelevantTime(regime: Regime, kind: Pause['kind']): boolean {
  return regime === 'UK' && (kind === 'id' || kind === 'fee');
}

export function computeDeadline(input: DeadlineInput): Deadline {
  const { regime, receivedOn, pauses, extended } = input;
  const ruleId = regime === 'UK' ? 'UK-ART12A' : 'EU-ART12-3';
  const notes: string[] = [];

  // Pass 1 (UK): the relevant time is the latest of receipt and the closed ID / fee replies.
  let start = receivedOn;
  for (const p of pauses) {
    if (setsRelevantTime(regime, p.kind) && p.receivedOn !== undefined && p.receivedOn > start) start = p.receivedOn;
  }
  // Pass 2: stop-the-clock pauses. When the start moved to a reply date, only the days after it count:
  // the month had not started before then, so a clarification answered by then adds nothing.
  const countFrom = start > receivedOn ? addDays(start, 1) : undefined;

  // Each counted pause is a [from, to] day range, both ends included. Overlapping or adjacent ranges are
  // merged before counting, so a day two pauses share (ID and clarification asked in one email) counts once.
  const ranges: [string, string][] = [];
  const openKinds: string[] = [];
  let startUnknown = false;
  for (const p of pauses) {
    if (!pausesClock(regime, p.kind)) {
      notes.push(`${regime}: ${p.kind} does not pause the clock`);
      continue;
    }
    if (p.receivedOn === undefined) {
      openKinds.push(p.kind);
      if (setsRelevantTime(regime, p.kind)) startUnknown = true;
      continue;
    }
    if (setsRelevantTime(regime, p.kind)) continue;
    const from = countFrom && countFrom > p.requestedOn ? countFrom : p.requestedOn;
    if (p.receivedOn >= from) ranges.push([from, p.receivedOn]);
  }
  const pausedDays = mergedDays(ranges);
  for (const kind of openKinds) notes.push(`Clock stopped: waiting for ${kind}`);
  if (start !== receivedOn) {
    notes.push(`UK: one calendar month from the relevant time, ${start} (latest of receipt, ID and fee)`);
  }
  notes.push(ROLL_FORWARD_NOTE);

  // Art. 12(3): tell the requester about an extension within one month of receipt (UK: of the relevant
  // time). Pauses and weekends are not added, so the notice date is never later than the law allows. It is
  // known while a pause is open, except while a UK ID or fee reply (which moves the relevant time) is awaited.
  const notifyExtensionBy = startUnknown ? '' : addCalendarMonths(start, 1);

  if (openKinds.length > 0) {
    return { dueOn: '', finalDueOn: '', notifyExtensionBy, pausedDays, ruleId, notes };
  }

  const baseDue = addDays(addCalendarMonths(start, 1), pausedDays);
  const dueOn = rollForwardWeekend(baseDue);
  if (dueOn !== baseDue) notes.push(`${baseDue} is a ${weekdayName(baseDue)}, so the due date moves to ${dueOn}`);
  // The two extra months run from the unrolled date: the earlier of the two readings.
  const extendedBase = addCalendarMonths(baseDue, 2);
  const finalDueOn = extended ? rollForwardWeekend(extendedBase) : dueOn;
  if (extended && finalDueOn !== extendedBase) {
    notes.push(`${extendedBase} is a ${weekdayName(extendedBase)}, so the extended date moves to ${finalDueOn}`);
  }
  return { dueOn, finalDueOn, notifyExtensionBy, pausedDays, ruleId, notes };
}
