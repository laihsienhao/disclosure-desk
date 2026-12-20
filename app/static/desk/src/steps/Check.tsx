import { useEffect, useState } from 'react';
import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import { api } from '../api';
import type { Workspace } from '../CaseWorkspace';
import type { ItemSummary, ItemViewResult } from '../lib/types';
import { excerpt, isOpenAmbiguity, NOT_ABOUT_REASON } from '../lib/review';
import { DECISION, STEP_PURPOSE } from '../lib/copy';
import { RedactedText } from '../components/RedactedText';
import { SuggestionCard } from '../components/ProposalPanel';
import { AskRovo, ROVO_TASKS } from '../components/AskRovo';
import { Loading } from '../components/common';

/** Check: items that matched on a first name only. For each, say whether it is about the subject. */
export function CheckStep({ ws }: { ws: Workspace }) {
  const open = ws.items.filter(isOpenAmbiguity);
  const closed = ws.detail.case.status === 'closed';
  const name = ws.detail.case.subject.fullNames[0] ?? 'this person';
  const [busy, setBusy] = useState(false);
  const act = async (what: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); await ws.refreshItems(); await ws.refreshCase(); ws.bump(); } catch (e) { ws.report(e, what); } finally { setBusy(false); }
  };

  // New Rovo suggestions show up while this step is open.
  useEffect(() => {
    let running = false;
    const t = setInterval(() => { if (running) return; running = true; void ws.refreshProposals().finally(() => { running = false; }); }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (open.length === 0) {
    return (
      <div className="dd-card dd-stack">
        <h2 className="dd-h2">Nothing to check</h2>
        <p className="dd-muted" style={{ margin: 0 }}>Every result that matched only a first name has an answer.</p>
        <div><Button appearance="primary" onClick={() => ws.goTo('Review')}>Go to Review</Button></div>
      </div>
    );
  }
  return (
    <div className="dd-stack-lg">
      <div className="dd-spread" style={{ alignItems: 'center' }}>
        <div>
          <h2 className="dd-h2">Check</h2>
          <div className="dd-muted">{STEP_PURPOSE.Check} <strong>{open.length} left to check.</strong></div>
        </div>
        <AskRovo caseId={ws.caseId} task={ROVO_TASKS.ambiguous} label="Ask Rovo about ambiguous results" />
      </div>
      {open.map((i) => (
        <CheckCard key={i.contentId} ws={ws} item={i} name={name} busy={busy || closed}
          onConfirm={() => void act("Could not save your answer", () => api.confirmSubject(ws.caseId, i.contentId))}
          onNot={() => void act("Could not mark it as not about this person", () => api.decide(ws.caseId, i.contentId, 'withhold', NOT_ABOUT_REASON))} />
      ))}
    </div>
  );
}

function CheckCard({ ws, item, name, busy, onConfirm, onNot }: { ws: Workspace; item: ItemSummary; name: string; busy: boolean; onConfirm: () => void; onNot: () => void }) {
  const [view, setView] = useState<ItemViewResult | undefined>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.getItemView(ws.caseId, item.contentId).then((v) => { if (live) setView(v); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.caseId, item.contentId, ws.version]);
  const suggestions = ws.proposals.filter((p) => p.status === 'pending' && p.itemId === item.contentId && p.kind === 'not-subject');
  const v = view && !('notVisible' in view) ? view : undefined;
  const first = v?.spans.find((s) => s.type === 'subject_ambiguous');
  const ex = v && first ? excerpt(v.flat.text, v.spans, v.redact, first) : undefined;
  return (
    <div className="dd-card dd-stack">
      <div className="dd-spread">
        <h3 className="dd-section-title" style={{ margin: 0 }}>{item.title || `(untitled ${item.type})`}</h3>
        <span className="dd-subtlest">{item.spaceKey.startsWith('~') ? 'personal space' : item.spaceKey}</span>
      </div>
      {!view && !failed && <Loading label="Loading the text" />}
      {failed && <div className="dd-muted">The text could not be loaded.</div>}
      {view && 'notVisible' in view && <div className="dd-muted">You cannot open this page.</div>}
      {ex && <div className="dd-reader" style={{ maxHeight: 160 }}><RedactedText text={ex.text} spans={ex.spans} redact={ex.redact} /></div>}
      {v && !ex && <div className="dd-muted">The first name is not in the version from the request date.</div>}
      {suggestions.map((x) => <SuggestionCard key={x.id} x={x} busy={busy} onResolve={(p, a) => void ws.resolveProposal(p, a)} />)}
      <div className="dd-row">
        <Button isDisabled={busy} onClick={onConfirm}>{`Yes, this is ${name}`}</Button>
        <Button isDisabled={busy} onClick={onNot}>{DECISION.notThisPerson}</Button>
        {item.unresolved && <Lozenge appearance="removed">Needs attention</Lozenge>}
      </div>
    </div>
  );
}
