import type { Deadline, ItemSummary } from './types';
import type { Step } from './copy';

export type { Step };
export type StepState = 'todo' | 'in-progress' | 'done' | 'attention';
export interface Progress { steps: Record<Step, { state: StepState; summary: string }>; next: { step: Step; label: string } }

export interface ProgressInput {
  searched: boolean;
  items: ItemSummary[];
  pendingProposals: number;
  packBuilt: boolean;
  packStale: boolean;
  changes: { events: number; gone: number };
  closed: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Where the case stands and what to do next, derived only from data the Desk already loads. */
export function caseProgress(input: ProgressInput): Progress {
  const { searched, items, packBuilt, packStale, changes, closed } = input;
  // Same rule as Check and Send: an item withheld (for example as not about this person) no longer needs checking.
  const toConfirm = items.filter((i) => i.ambiguous && !i.ambiguousConfirmed && i.decision !== 'withhold').length;
  const unreviewed = items.filter((i) => i.decision === 'unreviewed').length;

  const searchStep: Progress['steps']['Search'] = !searched
    ? { state: 'todo', summary: 'Not run yet' }
    : { state: 'done', summary: plural(items.length, 'result') + ' found' };
  if (changes.gone > 0) {
    searchStep.state = 'attention';
    searchStep.summary = `${plural(changes.gone, 'page')} trashed or deleted`;
  } else if (changes.events > 0 && searched) {
    searchStep.summary += `, ${plural(changes.events, 'change')} since the request`;
  }

  const check: Progress['steps']['Check'] = !searched
    ? { state: 'todo', summary: 'After the search' }
    : toConfirm > 0 ? { state: 'attention', summary: `${toConfirm} to check` } : { state: 'done', summary: 'Nothing to check' };

  const review: Progress['steps']['Review'] = !searched
    ? { state: 'todo', summary: 'After the search' }
    : items.length === 0 ? { state: 'done', summary: 'No results' }
      : unreviewed > 0 ? { state: 'in-progress', summary: `${unreviewed} of ${items.length} to decide` } : { state: 'done', summary: `All ${items.length} decided` };

  const send: Progress['steps']['Send'] = !packBuilt
    ? { state: 'todo', summary: 'Not built yet' }
    : packStale ? { state: 'attention', summary: 'Needs updating' } : { state: 'done', summary: 'Built' };

  let next: Progress['next'];
  if (closed) next = { step: 'Send', label: 'Case closed' };
  else if (!searched) next = { step: 'Search', label: 'Run the search' };
  else if (toConfirm > 0) next = { step: 'Check', label: `Check ${plural(toConfirm, 'ambiguous result')}` };
  else if (unreviewed > 0) next = { step: 'Review', label: `Review ${plural(unreviewed, 'result')}` };
  else if (!packBuilt) next = { step: 'Send', label: 'Build the pack' };
  else if (packStale) next = { step: 'Send', label: 'Update the pack' };
  else next = { step: 'Send', label: 'Open the pack' };

  return { steps: { Search: searchStep, Check: check, Review: review, Send: send }, next };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 86_400_000;
const fmtDate = (iso: string, today: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1]}${String(y) === today.slice(0, 4) ? '' : ` ${y}`}`;
};

/** One plain sentence about the clock: "Due 2 Jan, 17 days left", "Clock stopped", "Overdue by 3 days". */
export function deadlineSentence(d: Deadline, today: string): string {
  if (!d.dueOn) return 'Clock stopped';
  const extended = !!d.finalDueOn && d.finalDueOn !== d.dueOn;
  const due = extended ? d.finalDueOn : d.dueOn;
  const days = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
  const lead = extended ? `Extended to ${fmtDate(due, today)}` : `Due ${fmtDate(due, today)}`;
  if (days < 0) return `Overdue by ${plural(-days, 'day')}`;
  if (days === 0) return extended ? `${lead}, due today` : 'Due today';
  return `${lead}, ${plural(days, 'day')} left`;
}
