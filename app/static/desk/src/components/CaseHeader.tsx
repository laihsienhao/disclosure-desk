import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import { caseTitle } from '../lib/copy';
import { deadlineSentence, type Progress } from '../lib/progress';
import { dueState, extensionNoticeText, ruleText, todayIso } from '../lib/due';
import type { CaseDetail } from '../lib/types';
import { HelpPopup } from './Help';

const TONE = { success: 'success', moved: 'moved', removed: 'removed', default: 'default' } as const;

/** Title, the deadline in one sentence, and the one primary button: the next thing to do. */
export function CaseHeader({ detail, next, current, onNext, onBack, onPause, onClose, onToggleExtended }: {
  detail: CaseDetail; next: Progress['next']; current: string; onNext: () => void; onBack: () => void;
  onPause: () => void; onClose: () => void; onToggleExtended: () => void;
}) {
  const c = detail.case;
  const closed = c.status === 'closed';
  const today = todayIso();
  const d = detail.deadline;
  const openPause = c.pauses.find((p) => !p.receivedOn);
  const dueOn = d.finalDueOn && d.finalDueOn !== d.dueOn ? d.finalDueOn : d.dueOn;
  const tone = closed ? 'default' : TONE[dueState(dueOn, today).tone];
  return (
    <header className="dd-stack">
      <div><Button appearance="subtle" spacing="compact" onClick={onBack}>All cases</Button></div>
      <div className="dd-spread">
        <div className="dd-stack" style={{ minWidth: 280 }}>
          <h1 className="dd-title">{caseTitle(c.subject.fullNames[0] ?? '')}</h1>
          <div className="dd-row dd-muted" style={{ gap: 12 }}>
            <span>{c.regime === 'UK' ? 'UK GDPR' : 'EU GDPR'}</span>
            <span>Received {c.receivedOn}</span>
            {!closed && (
              <span className="dd-row" style={{ gap: 2 }}>
                <Lozenge appearance={tone}>{deadlineSentence(d, today)}</Lozenge>
                <HelpPopup label="How the deadline is worked out">
                  <ul className="dd-popup-list">
                    <li>{ruleText(d.ruleId)}</li>
                    {d.pausedDays > 0 && <li>Paused for {d.pausedDays} {d.pausedDays === 1 ? 'day' : 'days'}.</li>}
                    <li>{extensionNoticeText(d, c.extended)}</li>
                    {d.notes.length > 0 && <li>{d.notes.join('. ')}.</li>}
                  </ul>
                </HelpPopup>
              </span>
            )}
            {closed && <span>Closed on {c.closedOn}</span>}
            {openPause && <Lozenge appearance="moved">Paused</Lozenge>}
          </div>
          {!closed && (
            <div className="dd-row">
              <Button appearance="default" spacing="compact" onClick={onPause}>{openPause ? 'Record the reply' : 'Pause the clock'}</Button>
              <Button appearance="default" spacing="compact" onClick={onToggleExtended}>{c.extended ? 'Remove the extension' : 'Extend the deadline'}</Button>
              <Button appearance="default" spacing="compact" onClick={onClose}>Close case</Button>
            </div>
          )}
        </div>
        {/* On the step the action belongs to, that step has its own primary button. */}
        {!closed && next.step !== current && <Button appearance="primary" onClick={onNext}>{next.label}</Button>}
      </div>
    </header>
  );
}
