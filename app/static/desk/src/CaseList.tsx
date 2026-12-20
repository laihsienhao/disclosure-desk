import { useState } from 'react';
import Button from '@atlaskit/button/new';
import Heading from '@atlaskit/heading';
import Lozenge from '@atlaskit/lozenge';
import Badge from '@atlaskit/badge';
import Tooltip from '@atlaskit/tooltip';
import { FirstRun } from './components/FirstRun';
import { DueChip } from './components/DueChip';
import { isDueSoon } from './lib/due';
import { StatusLozenge } from './components/common';
import { NewCaseModal } from './components/NewCaseModal';
import type { CaseRow } from './lib/types';
import { caseTitle } from './lib/copy';
import logoUrl from './assets/logo.png';

export function CaseList({ cases, onOpen, onCreated }: { cases: CaseRow[]; onOpen: (id: string) => void; onCreated: (id: string) => void }) {
  const [creating, setCreating] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const open = cases.filter((c) => c.status !== 'closed');
  const closedCount = cases.length - open.length;
  const shown = showClosed ? cases : open;
  const dueSoon = open.filter((c) => isDueSoon(c.dueOn)).length;
  const alerts = open.filter((c) => c.holdEvents > 0).length;

  return (
    <div className="dd-stack-lg">
      <div className="dd-spread">
        <div className="dd-brand">
          <img className="dd-logo" src={logoUrl} alt="" width={32} height={32} />
          <div>
            <Heading size="large">Disclosure Desk</Heading>
            <div className="dd-muted">Prepare subject access requests from what Confluence holds about a person.</div>
          </div>
        </div>
        <Button appearance="primary" onClick={() => setCreating(true)}>New case</Button>
      </div>

      {cases.length > 0 && (
        <div className="dd-row" style={{ gap: 24 }}>
          <Stat label="Open cases" value={open.length} />
          <Stat label="Due within 7 days or overdue" value={dueSoon} tone={dueSoon ? 'warning' : undefined} />
          <Stat label="Cases with changes since the request" value={alerts} tone={alerts ? 'danger' : undefined} />
        </div>
      )}

      {cases.length === 0 ? (
        <FirstRun access="ok" onNewCase={() => setCreating(true)} />
      ) : (
        <div className="dd-card" style={{ padding: 0 }}>
          <table className="dd-table" aria-label="Cases">
            <thead>
              <tr><th>Case</th><th>Law</th><th>Received</th><th>Due</th><th>Status</th><th>Changes</th></tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr><td colSpan={6} className="dd-muted">No open cases.</td></tr>
              )}
              {shown.map((c) => (
                <tr key={c.id} className="dd-clickable" onClick={() => onOpen(c.id)}>
                  <td>
                    {/* The real control: the whole row is also clickable with a mouse. */}
                    <button type="button" className="dd-linkbtn" onClick={(e) => { e.stopPropagation(); onOpen(c.id); }}>{caseTitle(c.subjectName)}</button>
                    <div className="dd-subtlest dd-mono">{c.id}</div>
                  </td>
                  <td><Lozenge>{`${c.regime} GDPR`}</Lozenge></td>
                  <td>{c.receivedOn}</td>
                  <td>{c.status === 'closed' ? <span className="dd-muted">Closed</span> : <DueChip dueOn={c.dueOn} showDate />}</td>
                  <td><StatusLozenge status={c.status} /></td>
                  <td>
                    {c.holdEvents > 0 ? (
                      <Tooltip content={c.holdGone ? `${c.holdGone} pages trashed or deleted` : 'Pages changed since the request'}>
                        <span><Badge appearance={c.holdGone ? 'important' : 'primary'}>{c.holdEvents}</Badge></span>
                      </Tooltip>
                    ) : <span className="dd-subtlest">None</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {closedCount > 0 && (
            <div style={{ padding: '8px 12px' }}>
              <Button appearance="subtle" spacing="compact" onClick={() => setShowClosed((v) => !v)}>
                {showClosed ? 'Hide closed cases' : `Show closed cases (${closedCount})`}
              </Button>
            </div>
          )}
        </div>
      )}
      {creating && <NewCaseModal onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); onCreated(id); }} />}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'warning' | 'danger' }) {
  const color = tone === 'danger' ? 'var(--ds-text-danger, #AE2E24)' : tone === 'warning' ? 'var(--ds-text-warning, #A54800)' : 'var(--ds-text, #172B4D)';
  return (
    <div className="dd-card" style={{ minWidth: 160, padding: '12px 16px' }}>
      <div className="dd-subtlest">{label}</div>
      <div style={{ fontSize: 24, fontWeight: 653, color }}>{value}</div>
    </div>
  );
}
