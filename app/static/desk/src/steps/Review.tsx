import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import Toggle from '@atlaskit/toggle';
import SectionMessage from '@atlaskit/section-message';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition } from '@atlaskit/modal-dialog';
import Textfield from '@atlaskit/textfield';
import Tooltip from '@atlaskit/tooltip';
import { errorMessage } from '../lib/errors';
import { api, contentUrl, openUrl } from '../api';
import type { Workspace } from '../CaseWorkspace';
import type { ItemSummary, ItemView, ItemViewResult, Proposal } from '../lib/types';
import { discloseBlockers, filterItems, isOpenAmbiguity, keyCommand, moveSelection, NOT_ABOUT_REASON, withheldNote, withholdValue, type Filter } from '../lib/review';
import { DECISION } from '../lib/copy';
import { RedactedText, labelFor, type Selection } from '../components/RedactedText';
import { SuggestionCard } from '../components/ProposalPanel';
import { AskRovo, ROVO_TASKS } from '../components/AskRovo';
import { ErrorMessage, Kbd, Loading } from '../components/common';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'unreviewed', label: 'To decide' }, { id: 'disclosed', label: 'Disclosed' }, { id: 'withheld', label: 'Withheld' }, { id: 'all', label: 'All' },
];
const REASON_LABEL: Record<string, string> = { mentioned: 'Mentioned', author: 'Author', contributor: 'Contributor' };
export const reasonLabel = (r: string) => REASON_LABEL[r] ?? (r.startsWith('text:') ? `“${r.slice(5)}”` : r.startsWith('firstName:') ? `First name “${r.slice(10)}”` : r);
const SPAN_LABEL: Record<string, string> = { subject: 'this person', subject_ambiguous: 'first name only', tp_mention: 'other person, @mention', tp_name: 'other person', tp_email: 'email address', tp_phone: 'phone number', tp_id: 'ID' };

/** Review: one item at a time. Text on the left, the decision on the right. `active`: shortcuts and the suggestion poll run only while this step is open. */
export function ReviewStep({ ws, active = true }: { ws: Workspace; active?: boolean }) {
  const { caseId, items, proposals } = ws;
  const c = ws.detail.case;
  const closed = c.status === 'closed';
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<string | undefined>();
  const [view, setView] = useState<ItemViewResult | undefined>();
  const [viewError, setViewError] = useState<unknown>();
  const [sel, setSel] = useState<Selection | undefined>();
  const [holding, setHolding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState(false);
  const [focusedProposal, setFocusedProposal] = useState<string | undefined>();
  const viewReq = useRef(0);

  const visible = useMemo(() => filterItems(items, filter, proposals), [items, filter, proposals]);
  const summary = items.find((i) => i.contentId === selected);
  const pending = proposals.filter((p) => p.status === 'pending' && p.itemId);
  const mine = pending.filter((p) => p.itemId === selected);

  useEffect(() => { if (!selected || !visible.some((i) => i.contentId === selected)) setSelected(visible[0]?.contentId); }, [visible, selected]);

  const loadView = useCallback(async (contentId: string) => {
    const req = ++viewReq.current;
    setViewError(undefined);
    try {
      const v = await api.getItemView(caseId, contentId);
      if (req === viewReq.current) setView(v);
    } catch (e) { if (req === viewReq.current) { setView(undefined); setViewError(e); } }
  }, [caseId]);

  useEffect(() => { setView(undefined); setSel(undefined); if (selected) void loadView(selected); }, [selected, loadView]);
  // A suggestion accepted elsewhere, or a search run, can change what the item looks like.
  useEffect(() => { if (selected && view) void loadView(selected); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [ws.version]);

  // New suggestions from Rovo show up while you work.
  const pollRef = useRef(ws.refreshProposals);
  pollRef.current = ws.refreshProposals;
  useEffect(() => {
    if (!active) return;
    let running = false;
    const t = setInterval(() => { if (running) return; running = true; void pollRef.current().finally(() => { running = false; }); }, 3000);
    return () => clearInterval(t);
  }, [active]);

  // A pending suggestion for the open item takes the a / r keys.
  useEffect(() => {
    if (!focusedProposal || !mine.some((p) => p.id === focusedProposal)) setFocusedProposal(mine[0]?.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, proposals]);

  const gate = discloseBlockers(summary, view);

  /** Runs a write, then reloads what it can change. Every call is serial (api queue). Errors are shown. */
  const act = async (what: string, fn: () => Promise<unknown>, advance = false) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      // After a decision, move on to the next item (a shrinking filter does this by itself).
      if (advance && filter === 'all') setSelected((cur) => moveSelection(visible.map((i) => i.contentId), cur, 1));
      await ws.refreshItems();
      if (selected) await loadView(selected);
      await ws.refreshCase();
    } catch (e) { ws.report(e, what); } finally { setBusy(false); }
  };

  const disclose = () => {
    if (!selected || closed) return;
    if (gate.blockers.length) { setFlash(true); setTimeout(() => setFlash(false), 1200); return; }
    void act("Could not disclose it", () => api.decide(caseId, selected, 'disclose'), true);
  };
  const undo = () => { if (selected && !closed && summary?.decision !== 'unreviewed') void act("Could not clear the decision", () => api.decide(caseId, selected, 'unreviewed')); };
  const confirm = () => { if (selected) void act("Could not save your answer", () => api.confirmSubject(caseId, selected)); };
  const override = (start: number, end: number, action: 'redact' | 'reveal' | 'clear') => {
    if (selected) void act("Could not change what is hidden", () => api.setOverride(caseId, selected, start, end, action));
  };
  const notThisPerson = () => {
    if (!selected || closed) return;
    void act("Could not mark it as not about this person", () => api.decide(caseId, selected, 'withhold', NOT_ABOUT_REASON), true);
  };
  const resolve = async (p: Proposal, accept: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await ws.resolveProposal(p, accept); } finally { setBusy(false); }
  };

  // Keyboard review. Never while typing in an input or while a dialog is open.
  const latest = useRef({ visible, selected, holding, disclose, notThisPerson, undo, resolve, focusedProposal, mine, closed });
  latest.current = { visible, selected, holding, disclose, notThisPerson, undo, resolve, focusedProposal, mine, closed };
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const s = latest.current;
      if (s.holding || document.querySelector('[role="dialog"]')) return;
      const cmd = keyCommand({ key: e.key, target: e.target as HTMLElement | null, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey });
      if (!cmd) return;
      e.preventDefault();
      const ids = s.visible.map((i) => i.contentId);
      if (cmd === 'next') setSelected(moveSelection(ids, s.selected, 1));
      else if (cmd === 'prev') setSelected(moveSelection(ids, s.selected, -1));
      else if (cmd === 'disclose') s.disclose();
      else if (cmd === 'withhold') { if (s.selected && !s.closed) setHolding(true); }
      else if (cmd === 'notThisPerson') s.notThisPerson();
      else if (cmd === 'undo') s.undo();
      else {
        const p = s.mine.find((x) => x.id === s.focusedProposal);
        if (p) void s.resolve(p, cmd === 'accept');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  useEffect(() => { (document.querySelector(`[data-item="${selected}"]`) as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' }); }, [selected]);

  const setPolicy = (v: boolean) => void act("Could not change the staff names setting", () => api.setPolicy(caseId, v));

  if (items.length === 0) {
    return <div className="dd-muted">No results yet. Run the search in Search first.</div>;
  }

  const ids = visible.map((i) => i.contentId);
  const pos = selected ? ids.indexOf(selected) : -1;
  return (
    <div className="dd-stack-lg">
      <div className="dd-stack">
        <div className="dd-spread" style={{ alignItems: 'center' }}>
          <div className="dd-filters" role="toolbar" aria-label="Filter results" style={{ marginBottom: 0 }}>
            {FILTERS.map((f) => (
              <Button key={f.id} spacing="compact" appearance="subtle" isSelected={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label} ({filterItems(items, f.id, proposals).length})
              </Button>
            ))}
          </div>
          <span className="dd-row" style={{ gap: 4 }}>
            <Toggle id="dd-staff-names" isChecked={c.policy.discloseStaffNames} isDisabled={closed || busy} onChange={() => setPolicy(!c.policy.discloseStaffNames)} />
            <label htmlFor="dd-staff-names">Show staff names</label>
          </span>
        </div>
        <div className="dd-row">
          <Button spacing="compact" isDisabled={pos <= 0} onClick={() => setSelected(moveSelection(ids, selected, -1))}>Previous</Button>
          <span className="dd-muted" aria-live="polite">{pos >= 0 ? `Result ${pos + 1} of ${ids.length}` : 'No results in this view'}</span>
          <Button spacing="compact" isDisabled={pos < 0 || pos >= ids.length - 1} onClick={() => setSelected(moveSelection(ids, selected, 1))}>Next</Button>
        </div>
        <details>
          <summary style={{ cursor: 'pointer' }} className="dd-muted">List every result in this view</summary>
          {visible.length === 0 ? <div className="dd-muted" style={{ padding: 12 }}>Nothing here.</div> : (
            <ul className="dd-list" aria-label="Results" style={{ marginTop: 8 }}>
              {visible.map((i) => (
                <ItemRow key={i.contentId} i={i} selected={i.contentId === selected} notVisible={ws.notVisible.has(i.contentId)}
                  suggested={pending.some((p) => p.itemId === i.contentId)} onClick={() => setSelected(i.contentId)} />
              ))}
            </ul>
          )}
        </details>
      </div>

      {!summary ? (filter === 'unreviewed' ? (
        <div className="dd-row"><span className="dd-muted">Every result has a decision.</span><Button appearance="primary" onClick={() => ws.goTo('Send')}>Go to Send</Button></div>
      ) : <div className="dd-muted">Nothing in this view.</div>) : (
        <div className="dd-twocol dd-twocol-review">
          <ItemText ws={ws} summary={summary} view={view} viewError={viewError} sel={sel} setSel={setSel} busy={busy}
            onOverride={override} onRetry={() => selected && void loadView(selected)} notVisible={ws.notVisible.has(summary.contentId)} />
          <DecisionPanel ws={ws} summary={summary} view={view} gate={gate} flash={flash} busy={busy}
            onInclude={disclose} onHoldBack={() => setHolding(true)} onNotThisPerson={notThisPerson} onUndo={undo} onConfirm={confirm}>
            {mine.map((x) => (
              <SuggestionCard key={x.id} x={x} focused={x.id === focusedProposal} hints busy={busy} onFocus={() => setFocusedProposal(x.id)} onResolve={(p, a) => void resolve(p, a)} />
            ))}
          </DecisionPanel>
        </div>
      )}

      <div className="dd-row dd-muted" style={{ gap: 12 }} aria-label="Keyboard shortcuts">
        <span><Kbd>j</Kbd>/<Kbd>k</Kbd> next and previous</span><span><Kbd>a</Kbd>/<Kbd>r</Kbd> accept or reject a Rovo suggestion</span>
      </div>

      {holding && summary && (
        <HoldBackModal reasons={ws.detail.withholdReasons} title={summary.title} current={summary.withholdReason} currentForRequester={summary.requesterReason}
          onClose={() => setHolding(false)}
          onSubmit={async (reason, forRequester) => { await api.decide(caseId, summary.contentId, 'withhold', reason, forRequester); setHolding(false); await act("Could not withhold it", async () => undefined, true); }} />
      )}
    </div>
  );
}

function ItemRow({ i, selected, notVisible, suggested, onClick }: { i: ItemSummary; selected: boolean; notVisible: boolean; suggested: boolean; onClick: () => void }) {
  return (
    <li data-selected={selected ? 'true' : undefined} data-item={i.contentId}>
      <button type="button" className="dd-rowbtn" aria-current={selected ? 'true' : undefined} onClick={onClick}>
      <span className="dd-spread" style={{ gap: 8, flexWrap: 'nowrap' }}>
        <span className="dd-item-title" title={i.title}>{i.title || `(untitled ${i.type})`}</span>
        <Decision i={i} />
      </span>
      <span className="dd-subtlest" style={{ display: 'block' }}>{i.type}{i.location ? ` (${i.location})` : ''} · {i.spaceKey.startsWith('~') ? 'personal space' : i.spaceKey} · v{i.pinnedVersion || '?'}</span>
      <span className="dd-row" style={{ gap: 4, marginTop: 4 }}>
        {isOpenAmbiguity(i) && <Lozenge appearance="moved">First name only</Lozenge>}
        {i.unresolved && <Lozenge appearance="removed">Needs attention</Lozenge>}
        {notVisible && <Lozenge appearance="removed">You cannot open it</Lozenge>}
        {i.createdAfterRequest && <Lozenge>Created after the request</Lozenge>}
        {i.specialHints.length > 0 && <Lozenge appearance="new">May be sensitive</Lozenge>}
        {suggested && <Lozenge appearance="new">Rovo suggestion</Lozenge>}
        {i.unavailable && <Lozenge appearance="removed">Unavailable</Lozenge>}
      </span>
      </button>
    </li>
  );
}

export const Decision = ({ i }: { i: ItemSummary }) =>
  i.decision === 'disclose' ? <Lozenge appearance="success">{DECISION.include}</Lozenge>
    : i.decision === 'withhold' ? <Lozenge appearance="removed">{i.withholdReason === NOT_ABOUT_REASON ? DECISION.notThisPerson : DECISION.holdBack}</Lozenge>
      : <Lozenge>Not decided</Lozenge>;

interface TextProps {
  ws: Workspace; summary: ItemSummary; view: ItemViewResult | undefined; viewError: unknown; sel: Selection | undefined; setSel: (s: Selection | undefined) => void;
  busy: boolean; notVisible: boolean; onOverride: (s: number, e: number, a: 'redact' | 'reveal' | 'clear') => void; onRetry: () => void;
}

function ItemText(p: TextProps) {
  const { summary: s, view } = p;
  const closed = p.ws.detail.case.status === 'closed';
  const v = view && !('notVisible' in view) ? view : undefined;
  return (
    <div className="dd-card dd-stack" style={{ minWidth: 0 }}>
      <div className="dd-spread">
        <div style={{ minWidth: 0 }}>
          <h2 className="dd-h2">{s.title || `(untitled ${s.type})`}</h2>
          <div className="dd-subtlest">
            v{s.pinnedVersion || '?'} on the request date{v ? ` · ${v.textSource === 'snapshot' ? 'saved copy' : v.textSource === 'pinned' ? 'page history' : 'text not loaded'}` : ''}
          </div>
        </div>
        {(() => {
          const url = contentUrl(s);
          return url
            ? <Button spacing="compact" appearance="subtle" onClick={() => { openUrl(url).catch((e: unknown) => p.ws.report(e, "Could not open the page")); }}>Open in Confluence</Button>
            : <Tooltip content="The parent page of this comment is not known."><span className="dd-subtlest" tabIndex={0}>No link</span></Tooltip>;
        })()}
      </div>
      <div className="dd-row" style={{ gap: 4 }}>
        <span className="dd-subtlest">Matched on:</span>
        {s.reasons.map((r) => <Lozenge key={r} appearance="inprogress">{reasonLabel(r)}</Lozenge>)}
      </div>

      {p.viewError !== undefined && <ErrorMessage error={p.viewError} title="Could not load this result" onRetry={p.onRetry} />}
      {!view && p.viewError === undefined && <Loading label="Loading the text from the request date" />}
      {view && 'notVisible' in view && (
        <SectionMessage appearance="warning" title="You cannot open this page">
          <p style={{ margin: 0 }}>Someone on the case team who can open it must review it and build the pack.</p>
        </SectionMessage>
      )}
      {!view && p.notVisible && <div className="dd-subtlest">You could not open this page when the case loaded.</div>}

      {v && (
        <>
          {s.specialHints.length > 0 && (
            <SectionMessage appearance="discovery" title="May contain sensitive personal data">
              <div className="dd-row" style={{ gap: 4 }}>{s.specialHints.map((h) => <Lozenge key={h} appearance="new">{h}</Lozenge>)}</div>
            </SectionMessage>
          )}
          <Legend />
          {v.textSource === 'none' ? (
            <div className="dd-reader dd-muted">{v.textError ? `The text could not be loaded: ${v.textError}` : 'No text from the request date is available.'}{s.unresolved ? ` (${s.unresolved})` : ''}</div>
          ) : (
            <RedactedText text={v.flat.text} spans={v.spans} redact={v.redact} onSelect={(x) => p.setSel(x)} selected={p.sel} />
          )}
          {p.sel && <SelectionBar view={v} sel={p.sel} busy={p.busy || closed} onOverride={p.onOverride} onClose={() => p.setSel(undefined)} />}
          {v.staleOverrides.length > 0 && (
            <SectionMessage appearance="warning" title="Manual redactions that no longer match the text">
              <p style={{ margin: 0 }}>Text you chose to show is hidden again until you redo it.</p>
              <ul style={{ margin: '8px 0 0' }}>
                {v.staleOverrides.map((o) => (
                  <li key={`${o.start}-${o.end}`} className="dd-row">
                    <span>{o.action === 'reveal' ? 'Revealed' : 'Hidden'} text at characters {o.start} to {o.end}</span>
                    <Button spacing="compact" isDisabled={p.busy || closed} onClick={() => p.onOverride(o.start, o.end, 'clear')}>Clear</Button>
                  </li>
                ))}
              </ul>
            </SectionMessage>
          )}
        </>
      )}
    </div>
  );
}

interface PanelProps {
  ws: Workspace; summary: ItemSummary; view: ItemViewResult | undefined; gate: { blockers: string[]; needsConfirm: boolean }; flash: boolean; busy: boolean;
  onInclude: () => void; onHoldBack: () => void; onNotThisPerson: () => void; onUndo: () => void; onConfirm: () => void; children?: React.ReactNode;
}

function DecisionPanel(p: PanelProps) {
  const { summary: s } = p;
  const closed = p.ws.detail.case.status === 'closed';
  const heldBackNote = s.decision === 'withhold' ? withheldNote(s.withholdReason, s.requesterReason) : undefined;
  return (
    <div className="dd-card dd-stack" aria-label="Decision">
      <div className="dd-row"><span className="dd-subtlest">Decision:</span><Decision i={s} /></div>
      {heldBackNote && <div className="dd-muted">{heldBackNote}</div>}
      {p.gate.blockers.length > 0 && p.view && (
        <div style={{ outline: p.flash ? '2px solid var(--ds-border-warning, #E56910)' : 'none', borderRadius: 4 }}>
          <SectionMessage appearance="warning" title="Before you can disclose this">
            <ul style={{ margin: 0, paddingLeft: 18 }}>{p.gate.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            {p.gate.needsConfirm && !closed && <div style={{ marginTop: 8 }}><Button spacing="compact" onClick={p.onConfirm}>{`Yes, this is ${p.ws.detail.case.subject.fullNames[0] ?? 'this person'}`}</Button></div>}
          </SectionMessage>
        </div>
      )}
      <div className="dd-stack">
        <Button appearance="primary" shouldFitContainer isDisabled={closed || p.busy || p.gate.blockers.length > 0} onClick={p.onInclude}>{DECISION.include} (d)</Button>
        <Button shouldFitContainer isDisabled={closed || p.busy} onClick={p.onHoldBack}>{DECISION.holdBack} (w)</Button>
        <Button shouldFitContainer isDisabled={closed || p.busy} onClick={p.onNotThisPerson}>{DECISION.notThisPerson} (n)</Button>
        <Button appearance="subtle" shouldFitContainer isDisabled={closed || p.busy || s.decision === 'unreviewed'} onClick={p.onUndo}>Clear decision (u)</Button>
      </div>
      <div className="dd-stack">
        {p.children}
        <AskRovo caseId={p.ws.caseId} task={ROVO_TASKS.exemptions} label="Ask Rovo to suggest exemptions" />
      </div>
    </div>
  );
}

function Legend() {
  return (
    <div className="dd-legend" aria-hidden>
      <span><i className="dd-swatch dd-subject" /> This person</span>
      <span><i className="dd-swatch dd-ambiguous" /> First name only</span>
      <span><i className="dd-swatch dd-bar" /> Hidden (click to change)</span>
      <span><i className="dd-swatch dd-tp" /> Other person, shown</span>
    </div>
  );
}

/** What the reviewer clicked, and the whole-span overrides that apply to it. */
function SelectionBar({ view, sel, busy, onOverride, onClose }: { view: ItemView; sel: Selection; busy: boolean; onOverride: (s: number, e: number, a: 'redact' | 'reveal' | 'clear') => void; onClose: () => void }) {
  const inside = view.spans.filter((x) => x.start >= sel.start && x.end <= sel.end);
  const covered = (a: { start: number; end: number }) => view.redact.some((r) => r.start <= a.start && r.end >= a.end);
  return (
    <div className="dd-card" style={{ padding: '10px 14px' }}>
      <div className="dd-spread" style={{ alignItems: 'center' }}>
        <div className="dd-stack" style={{ minWidth: 0 }}>
          {inside.length === 0 && <span className="dd-muted">Clear this under "Manual redactions that no longer match the text".</span>}
          {inside.map((x) => {
            const ov = view.item.overrides.find((o) => o.start === x.start && o.end === x.end);
            const red = covered(x);
            return (
              <div key={`${x.start}-${x.end}`} className="dd-row">
                <span>“{view.flat.text.slice(x.start, x.end)}”</span>
                <span className="dd-subtlest">{SPAN_LABEL[x.type] ?? x.type} · {red ? `hidden as ${labelFor(x.type)}` : 'shown'}{ov ? ` · manual: ${ov.action}` : ''}</span>
                {ov ? <Button spacing="compact" isDisabled={busy} onClick={() => onOverride(x.start, x.end, 'clear')}>Clear manual change</Button>
                  : red ? <Button spacing="compact" isDisabled={busy} onClick={() => onOverride(x.start, x.end, 'reveal')}>Reveal</Button>
                    : <Button spacing="compact" isDisabled={busy} onClick={() => onOverride(x.start, x.end, 'redact')}>Hide</Button>}
              </div>
            );
          })}
        </div>
        <Button spacing="compact" appearance="subtle" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}

function HoldBackModal({ reasons, title, current, currentForRequester, onClose, onSubmit }: { reasons: string[]; title: string; current?: string; currentForRequester?: string; onClose: () => void; onSubmit: (reason: string, forRequester?: string) => Promise<void> }) {
  const options = [...reasons.map((r) => ({ label: r === 'member-state exemption' ? 'Member-state exemption (say which)' : r[0]!.toUpperCase() + r.slice(1), value: r })), { label: 'Other (describe it)', value: 'other' }];
  const initial = current ? (options.find((o) => o.value === current) ?? (current.includes(':') ? options.find((o) => o.value === current.slice(0, current.indexOf(':'))) : undefined)) : undefined;
  const [reason, setReason] = useState<string>(initial?.value ?? '');
  const [detail, setDetail] = useState(current?.includes(':') ? current.slice(current.indexOf(':') + 1) : '');
  const [forRequester, setForRequester] = useState(currentForRequester ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const value = reason === 'other' && !forRequester.trim() ? undefined : withholdValue(reason, detail);
  const needsText = reason === 'other' || reason === 'member-state exemption';
  const textRef = useRef<HTMLInputElement | null>(null);
  const submit = async () => {
    if (!value || busy) return;
    setBusy(true); setError(undefined);
    try { await onSubmit(value, reason === 'other' ? forRequester.trim() : undefined); } catch (e) { setError(errorMessage(e)); setBusy(false); }
  };
  const choose = (v: string) => {
    setReason(v); setError(undefined);
    if (v === 'other' || v === 'member-state exemption') setTimeout(() => textRef.current?.focus(), 0);
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } };
  return (
    <ModalTransition>
      <Modal onClose={onClose} width="medium">
        <ModalHeader><ModalTitle>Withhold “{title}”</ModalTitle></ModalHeader>
        <ModalBody>
          <div className="dd-stack">
            <fieldset style={{ border: 0, margin: 0, padding: 0 }} onKeyDown={onEnter}>
              <legend className="dd-section-title">Reason</legend>
              <div role="radiogroup" aria-label="Reason" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {options.map((o, i) => (
                  <label key={o.value} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: 'var(--ds-text, #172B4D)' }}>
                    <input type="radio" name="dd-withhold-reason" value={o.value} checked={reason === o.value} onChange={() => choose(o.value)}
                      autoFocus={i === 0 && !reason} style={{ accentColor: 'var(--ds-background-brand-bold, #0C66E4)' }} />
                    {o.label}
                  </label>
                ))}
              </div>
            </fieldset>
            {needsText && (
              <label>
                <div className="dd-section-title">{reason === 'other' ? 'Describe the reason (internal record)' : 'Which member-state exemption'}</div>
                <Textfield ref={textRef} value={detail} onKeyDown={onEnter} onChange={(e) => setDetail((e.target as HTMLInputElement).value)} aria-label="Reason detail" />
                <div className="dd-subtlest" style={{ marginTop: 4 }}>{reason === 'other'
                  ? 'Only the case team sees this.'
                  : 'The requester sees this, with names and contact details hidden.'}</div>
              </label>
            )}
            {reason === 'other' && (
              <label>
                <div className="dd-section-title">Reason the requester sees</div>
                <Textfield value={forRequester} onKeyDown={onEnter} onChange={(e) => setForRequester((e.target as HTMLInputElement).value)} aria-label="Reason the requester sees" />
                <div className="dd-subtlest" style={{ marginTop: 4 }}>Shown as "Other: ..." with names and contact details hidden.</div>
              </label>
            )}
            {error && <div role="alert" style={{ color: 'var(--ds-text-danger, #AE2E24)' }}>{error}</div>}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>Cancel</Button>
          <Button appearance="primary" isDisabled={!value || busy} onClick={() => void submit()}>Withhold</Button>
        </ModalFooter>
      </Modal>
    </ModalTransition>
  );
}
