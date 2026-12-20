import type { Deadline } from './types';
/** Lozenge appearance: success = green, moved = amber, removed = red. */
export type DueTone = 'success' | 'moved' | 'removed' | 'default';
export interface DueState { tone: DueTone; label: string; days?: number }

const DAY = 86_400_000;
export const todayIso = () => new Date().toISOString().slice(0, 10);

/** Days from today to the due date (UTC dates). '' = clock stopped by an open pause. */
export function dueState(dueOn: string, today: string = todayIso()): DueState {
  if (!dueOn) return { tone: 'default', label: 'Clock stopped' };
  const days = Math.round((Date.parse(`${dueOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
  const plural = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
  if (days < 0) return { tone: 'removed', days, label: `Overdue ${plural(-days)}` };
  if (days === 0) return { tone: 'moved', days, label: 'Due today' };
  return { tone: days <= 7 ? 'moved' : 'success', days, label: `${plural(days)} left` };
}

/** The case list's "due within 7 days" tile: exactly the cases whose chip is amber or red. */
export const isDueSoon = (dueOn: string, today: string = todayIso()) => {
  const t = dueState(dueOn, today).tone;
  return t === 'moved' || t === 'removed';
};

/** The rule applied, with its citation. See docs/legal-rules.md. */
export function ruleText(ruleId: string): string {
  return ruleId === 'UK-ART12A'
    ? 'Rule: UK GDPR Art. 12A, one calendar month from the relevant time (latest of receipt, ID and fee)'
    : 'Rule: GDPR Art. 12(3), one month from receipt';
}

/**
 * The extension-notice line under "How the deadline is worked out". The notice date (Art. 12(3)) is one
 * month from receipt, or from the UK relevant time, so a long pause can carry it into the past: say so.
 */
export function extensionNoticeText(d: Pick<Deadline, 'notifyExtensionBy' | 'finalDueOn' | 'ruleId'>, extended: boolean, today: string = todayIso()): string {
  const from = d.ruleId === 'UK-ART12A' ? 'the relevant time' : 'receipt';
  const by = d.notifyExtensionBy;
  const head = extended ? `Extended to ${d.finalDueOn || 'a date to be set'}.` : '';
  if (!by) return extended ? head : 'You can extend once the clock is running.';
  const notice = by < today
    ? extended
      ? `The date to tell the requester why, ${by} (one month from ${from}), has passed. If you have not told them yet, tell them now.`
      : `The date to tell the requester about an extension, ${by} (one month from ${from}), has passed. Get advice before you extend.`
    : `${extended ? 'Tell' : 'If you extend, tell'} the requester why by ${by}, one month from ${from}.`;
  return head ? `${head} ${notice}` : notice;
}

/** Matches retentionDue: data goes once today is more than N days after closedOn, at the next daily run. */
export function retentionNote(days: number): string {
  return `Case data is kept for ${days} day${days === 1 ? '' : 's'} after closing. The pack page stays in Confluence.`;
}
