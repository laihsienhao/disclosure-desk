import Lozenge from '@atlaskit/lozenge';
import { dueState, todayIso } from '../lib/due';

const TONE = { success: 'green', moved: 'amber', removed: 'red', default: 'grey' } as const;

/** Due-date chip: green > 7 days, amber at 7 or fewer, red when overdue, "Clock stopped" while paused. */
export function DueChip({ dueOn, today = todayIso(), showDate = false }: { dueOn: string; today?: string; showDate?: boolean }) {
  const s = dueState(dueOn, today);
  return (
    <span data-tone={TONE[s.tone]} title={dueOn ? `Due ${dueOn}` : 'The clock is paused'}>
      <Lozenge appearance={s.tone} isBold={s.tone !== 'success' && s.tone !== 'default'}>
        {s.label}{showDate && dueOn ? ` · ${dueOn}` : ''}
      </Lozenge>
    </span>
  );
}
