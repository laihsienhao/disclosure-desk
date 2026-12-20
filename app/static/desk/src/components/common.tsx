import { createContext, useContext, type ReactNode } from 'react';
import SectionMessage, { SectionMessageAction } from '@atlaskit/section-message';
import Lozenge from '@atlaskit/lozenge';
import Spinner from '@atlaskit/spinner';
import { errorMessage } from '../lib/errors';
import type { CaseStatus } from '../lib/types';

export { DISCLAIMER } from '../lib/copy';

/** Shows a resolver error to the user (never swallowed). */
export function ErrorMessage({ error, title = 'Something went wrong', onRetry, onDismiss }: { error: unknown; title?: string; onRetry?: () => void; onDismiss?: () => void }) {
  const actions = [
    ...(onRetry ? [<SectionMessageAction key="retry" onClick={onRetry}>Try again</SectionMessageAction>] : []),
    ...(onDismiss ? [<SectionMessageAction key="dismiss" onClick={onDismiss}>Dismiss</SectionMessageAction>] : []),
  ];
  return (
    <SectionMessage appearance="error" title={title} actions={actions}>
      <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{errorMessage(error)}</p>
    </SectionMessage>
  );
}

export function Loading({ label }: { label: string }) {
  return <div className="dd-row dd-muted" role="status" style={{ padding: '24px 0' }}><Spinner size="medium" label={label} /> {label}</div>;
}

const STATUS: Record<CaseStatus, { text: string; appearance: 'default' | 'inprogress' | 'moved' | 'new' | 'removed' | 'success' }> = {
  open: { text: 'Open', appearance: 'new' },
  searching: { text: 'Searching', appearance: 'inprogress' },
  reviewing: { text: 'Reviewing', appearance: 'inprogress' },
  'pack-built': { text: 'Pack built', appearance: 'success' },
  closed: { text: 'Closed', appearance: 'default' },
};
export const StatusLozenge = ({ status }: { status: CaseStatus }) => <Lozenge appearance={STATUS[status].appearance}>{STATUS[status].text}</Lozenge>;

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="dd-kbd">{children}</kbd>;

/** Error reporting for the workspace: every failed call lands here and is shown at the top of the page. */
export const ReportContext = createContext<(e: unknown, title?: string) => void>(() => undefined);
export const useReport = () => useContext(ReportContext);

/** Whether the Ask Rovo buttons may be shown (rovo.isEnabled), and a hook to hide them after a failure. */
export const RovoContext = createContext<{ available: boolean; disable: () => void }>({ available: false, disable: () => undefined });

export const fmtTime = (iso: string) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '');
