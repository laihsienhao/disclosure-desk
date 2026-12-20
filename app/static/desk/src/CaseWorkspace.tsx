import { useCallback, useEffect, useRef, useState } from 'react';
import Button from '@atlaskit/button/new';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition } from '@atlaskit/modal-dialog';
import SectionMessage from '@atlaskit/section-message';
import ProgressBar from '@atlaskit/progress-bar';
import { api } from './api';
import { runCursorLoop } from './lib/loop';
import { errorMessage } from './lib/errors';
import type { CaseDetail, ItemSummary, PackResult, PackStatus, Pause, Proposal, SearchProgress } from './lib/types';
import { retentionNote } from './lib/due';
import { caseProgress } from './lib/progress';
import type { Step } from './lib/copy';
import { ErrorMessage, Loading, ReportContext } from './components/common';
import { PauseControls } from './components/PauseControls';
import { CaseHeader } from './components/CaseHeader';
import { Stepper } from './components/Stepper';
import { ChangesBanner } from './components/ChangesBanner';
import { ChangesSection, SearchStep } from './steps/Search';
import { ReviewStep } from './steps/Review';
import { CheckStep } from './steps/Check';
import { SendStep } from './steps/Send';

export interface SearchState { running: boolean; phase?: 'query' | 'items'; processed: number; total: number; lastNew?: number }
export type PackDone = Extract<PackResult, { done: true }>;
/**
 * Pack build state. It lives here, not in the Pack tab, so a build keeps running and stays visible
 * when the user switches tabs (the tab panels unmount), and a second build cannot start meanwhile.
 * A failed build is reported through `report`, which is also workspace-level.
 */
export interface PackState {
  /** Last getPackStatus answer, kept so the tab shows it at once when it remounts. */
  status?: PackStatus;
  building?: { phase: 'drift' | 'build'; checked: number; total: number };
  blockers?: string[];
  pageMissing: boolean;
  result?: PackDone;
}
interface Drift { checking: boolean; checked: number; newEvents: number; done: boolean }
interface Problem { id: number; error: unknown; title?: string }

/** Shared case state and actions passed to the tabs. */
export interface Workspace {
  caseId: string;
  detail: CaseDetail;
  items: ItemSummary[];
  proposals: Proposal[];
  /** Content ids the Desk-load drift check could not read as this user ("not visible to you"; never persisted). */
  notVisible: Set<string>;
  search: SearchState;
  /** Bumped whenever hold events, search runs or the pack may have changed, so tabs reload them. */
  version: number;
  report: (e: unknown, title?: string) => void;
  refreshCase: () => Promise<void>;
  refreshItems: () => Promise<void>;
  refreshProposals: () => Promise<void>;
  runSearch: (started?: SearchProgress) => Promise<void>;
  pack: PackState;
  loadPackStatus: () => Promise<void>;
  /** First build, rebuild, or an explicit new pack page (spaceKey). Ignored while a build runs. */
  buildPack: (spaceKey?: string) => Promise<void>;
  dismissBlockers: () => void;
  bump: () => void;
  /** Accept or reject a Rovo suggestion; an accepted alias continues as an alias-only search. */
  resolveProposal: (p: Proposal, accept: boolean) => Promise<void>;
  goTo: (s: Step) => void;
}

export function CaseWorkspace({ caseId, onBack }: { caseId: string; onBack: () => void }) {
  const [detail, setDetail] = useState<CaseDetail>();
  const [loadError, setLoadError] = useState<unknown>();
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [notVisible, setNotVisible] = useState<Set<string>>(new Set());
  const [drift, setDrift] = useState<Drift>({ checking: false, checked: 0, newEvents: 0, done: false });
  const [search, setSearch] = useState<SearchState>({ running: false, processed: 0, total: 0 });
  const [pack, setPack] = useState<PackState>({ pageMissing: false });
  const packRunning = useRef(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [version, setVersion] = useState(0);
  const [step, setStep] = useState<Step>('Search');
  const [searchRuns, setSearchRuns] = useState<boolean | undefined>();
  const sectionRef = useRef<HTMLElement | null>(null);
  const firstStep = useRef(true);
  const [pausing, setPausing] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showChanges, setShowChanges] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeNote, setCloseNote] = useState<string>();
  const nextId = useRef(1);

  const report = useCallback((error: unknown, title?: string) => {
    // The same failure repeating (e.g. the 3 s proposal poll) is shown once, not stacked.
    setProblems((p) => (p.some((x) => x.title === title && errorMessage(x.error) === errorMessage(error)) ? p : [...p, { id: nextId.current++, error, ...(title ? { title } : {}) }]));
  }, []);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  // Whether any search has run (the steps explain what to do first when none has).
  useEffect(() => {
    let live = true;
    api.listSearchRuns(caseId).then((r) => { if (live) setSearchRuns(r.length > 0); }, (e) => { if (live) { setSearchRuns(false); report(e, "Could not load the search log"); } });
    return () => { live = false; };
  }, [caseId, version, report]);
  // Searched once there are runs or items; unknown until the first answer.
  const searched = searchRuns === true || items.length > 0;
  const searchKnown = searchRuns !== undefined || items.length > 0;
  // Move focus to the new step's heading so keyboard and screen reader users land on the content.
  useEffect(() => {
    if (firstStep.current) { firstStep.current = false; return; }
    const h = sectionRef.current?.querySelector('h2');
    if (h) { h.setAttribute('tabindex', '-1'); (h as HTMLElement).focus(); }
  }, [step]);

  const refreshCase = useCallback(async () => {
    try { setDetail(await api.getCase(caseId)); setLoadError(undefined); } catch (e) { report(e, "Could not refresh the case"); }
  }, [caseId, report]);
  const refreshItems = useCallback(async () => {
    try { setItems(await api.listItems(caseId)); } catch (e) { report(e, "Could not load the results"); }
  }, [caseId, report]);
  const refreshProposals = useCallback(async () => {
    try { setProposals(await api.listProposals(caseId)); } catch (e) { report(e, "Could not load Rovo suggestions"); }
  }, [caseId, report]);

  const runSearch = useCallback(async (started?: SearchProgress) => {
    setSearch({ running: true, processed: 0, total: 0 });
    try {
      // An alias accept already started the run (resolveProposal returned its first progress): continue it.
      let first = started;
      const step = (cursor?: string): Promise<SearchProgress> => {
        if (first) { const f = first; first = undefined; return Promise.resolve(f); }
        return api.runSearch(caseId, cursor);
      };
      const done = await runCursorLoop<SearchProgress>(
        step,
        (p) => setSearch({ running: !p.done, ...(p.done ? {} : { phase: p.phase }), processed: p.processed, total: p.total }),
      );
      if (done.done) setSearch({ running: false, processed: done.processed, total: done.total, lastNew: done.run.newItems });
    } catch (e) {
      setSearch((s) => ({ ...s, running: false }));
      report(e, 'The search stopped');
    }
    await refreshCase();
    await refreshItems();
    bump();
  }, [caseId, report, refreshCase, refreshItems, bump]);

  const resolveProposal = useCallback(async (p: Proposal, accept: boolean) => {
    try {
      const out = await api.resolveProposal(caseId, p.id, accept);
      await refreshProposals();
      await refreshItems();
      await refreshCase();
      bump();
      if (out.search) void runSearch(out.search); // alias accepted: continue the alias-only search
    } catch (e) { report(e, accept ? 'Suggestion not accepted' : 'Suggestion not rejected'); }
  }, [caseId, refreshProposals, refreshItems, refreshCase, bump, runSearch, report]);

  const loadPackStatus = useCallback(async () => {
    try { const status = await api.getPackStatus(caseId); setPack((p) => ({ ...p, status })); } catch (e) { report(e, "Could not check the pack"); }
  }, [caseId, report]);

  const buildPack = useCallback(async (spaceKey?: string) => {
    if (packRunning.current) return; // one build loop at a time
    packRunning.current = true;
    setPack((p) => ({ ...p, blockers: undefined, result: undefined, building: { phase: 'drift', checked: 0, total: items.length } }));
    try {
      const end = await runCursorLoop<PackResult>(
        (cursor) => api.buildPack(caseId, { ...(cursor ? { cursor } : {}), ...(spaceKey ? { spaceKey } : {}) }),
        (r) => { if (!r.done && 'phase' in r) setPack((p) => ({ ...p, building: { phase: r.phase, checked: r.checked, total: r.total } })); },
        { isTerminal: (r) => !r.done && ('blocked' in r || 'pageMissing' in r) },
      );
      // Typed results: branch on their shape, never on error text.
      if (end.done) setPack((p) => ({ ...p, result: end, pageMissing: false }));
      else if ('blocked' in end) setPack((p) => ({ ...p, blockers: end.blocked.blockers }));
      else if ('pageMissing' in end) setPack((p) => ({ ...p, pageMissing: true }));
    } catch (e) {
      report(e, 'The pack was not built');
    } finally {
      packRunning.current = false;
      setPack((p) => ({ ...p, building: undefined }));
    }
    await loadPackStatus();
    await refreshCase();
    bump();
  }, [caseId, items.length, report, loadPackStatus, refreshCase, bump]);
  const dismissBlockers = useCallback(() => setPack((p) => ({ ...p, blockers: undefined })), []);

  // Load, then the Desk-load safety net: checkDriftPage as the user, page by page.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try { setDetail(await api.getCase(caseId)); } catch (e) { setLoadError(e); return; }
      await refreshItems();
      await refreshProposals();
      setDrift({ checking: true, checked: 0, newEvents: 0, done: false });
      let cursor: string | undefined;
      let created = 0;
      const nv = new Set<string>();
      try {
        for (let i = 0; i < 400 && !cancelled; i++) {
          const page = await api.checkDriftPage(caseId, cursor);
          created += page.events.length;
          page.notVisible.forEach((id) => nv.add(id));
          setDrift({ checking: true, checked: (i + 1) * 25, newEvents: created, done: false });
          if (!page.next) break;
          cursor = page.next;
        }
        if (cancelled) return;
        setNotVisible(nv);
        setDrift({ checking: false, checked: 0, newEvents: created, done: true });
        if (created) { setDetail(await api.getCase(caseId)); await refreshItems(); bump(); }
      } catch (e) {
        if (!cancelled) { setDrift({ checking: false, checked: 0, newEvents: created, done: true }); report(e, "Could not check for changes since the request"); }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caseId]);

  if (loadError !== undefined && !detail) {
    return (
      <div className="dd-stack">
        <Button appearance="subtle" onClick={onBack}>All cases</Button>
        <ErrorMessage error={loadError} title="Could not open the case" onRetry={() => { void api.getCase(caseId).then((x) => { setDetail(x); setLoadError(undefined); }, setLoadError); }} />
      </div>
    );
  }
  if (!detail) return <Loading label="Opening the case" />;

  const c = detail.case;
  const closed = c.status === 'closed';
  const pending = proposals.filter((p) => p.status === 'pending').length;

  const ws: Workspace = {
    caseId, detail, items, proposals, notVisible, search, version, report, refreshCase, refreshItems, refreshProposals, runSearch,
    pack, loadPackStatus, buildPack, dismissBlockers, bump, resolveProposal, goTo: setStep,
  };

  const confirmClose = async () => {
    setCloseBusy(true);
    try {
      const r = await api.closeCase(caseId);
      if (!r.closed) setCloseNote(r.message);
      else { setClosing(false); setCloseNote(undefined); await refreshCase(); }
    } catch (e) { setClosing(false); report(e, 'The case was not closed'); } finally { setCloseBusy(false); }
  };
  const savePauses = async (pauses: Pause[]) => { await api.setPause(caseId, pauses); await refreshCase(); };
  const toggleExtended = async () => {
    try { await api.setExtended(caseId, !c.extended); await refreshCase(); } catch (e) { report(e, 'The extension was not changed'); }
  };

  const progress = caseProgress({
    searched, items, pendingProposals: pending, packBuilt: !!c.packBuiltAt || !!pack.status?.built, packStale: detail.packStale,
    changes: detail.hold, closed,
  });
  // A modal, not a scroll: the Desk iframe grows to fit its content, so scrolling inside it does not move the page.
  const goChanges = () => setShowChanges(true);
  const needSearch = (
    <div className="dd-card dd-stack">
      <p style={{ margin: 0 }}>Run the search in Search first.</p>
      <div><Button appearance="primary" onClick={() => setStep('Search')}>Go to Search</Button></div>
    </div>
  );

  return (
    <ReportContext.Provider value={report}>
      <div className="dd-stack-lg">
        <CaseHeader
          detail={detail} next={progress.next} current={step} onNext={() => setStep(progress.next.step)} onBack={onBack}
          onPause={() => setPausing(true)} onToggleExtended={() => void toggleExtended()} onClose={() => { setCloseNote(undefined); setClosing(true); }}
        />
        {closed && c.closedOn && <p className="dd-muted" style={{ margin: 0 }}>{retentionNote(detail.retentionDays)}</p>}

        {problems.map((p) => (
          <ErrorMessage key={p.id} error={p.error} {...(p.title ? { title: p.title } : {})} onDismiss={() => setProblems((all) => all.filter((x) => x.id !== p.id))} />
        ))}

        {drift.checking && (
          <div className="dd-row dd-muted" role="status">
            <span>Checking for changes...</span>
            <div style={{ width: 200 }}><ProgressBar isIndeterminate ariaLabel="Checking for changes" /></div>
          </div>
        )}
        <ChangesBanner events={detail.hold.events} gone={detail.hold.gone} onOpen={goChanges} />
        {drift.done && notVisible.size > 0 && (
          <SectionMessage appearance="warning" title={`${notVisible.size} ${notVisible.size === 1 ? 'page' : 'pages'} you cannot open`}>
            <p style={{ margin: 0 }}>Someone on the case team who can open them must review them and build the pack.</p>
            <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>{[...notVisible].map((id) => <li key={id}>{items.find((i) => i.contentId === id)?.title || `content ${id}`}</li>)}</ul>
          </SectionMessage>
        )}

        <Stepper progress={progress} current={step} onSelect={setStep} />
        <section ref={sectionRef} aria-label={step} className="dd-stack-lg">
          {step === 'Search' && <SearchStep ws={ws} />}
          {step === 'Check' && (!searchKnown ? <Loading label="Loading" /> : searched ? <CheckStep ws={ws} /> : needSearch)}
          {step === 'Review' && (!searchKnown ? <Loading label="Loading" /> : searched ? <ReviewStep ws={ws} active /> : needSearch)}
          {step === 'Send' && <SendStep ws={ws} />}
        </section>
      </div>
      <ModalTransition>
        {showChanges && (
          <Modal onClose={() => setShowChanges(false)} width="large">
            <ModalHeader><ModalTitle>Changes since the request</ModalTitle></ModalHeader>
            <ModalBody><ChangesSection ws={ws} inDialog /></ModalBody>
            <ModalFooter><Button appearance="primary" onClick={() => setShowChanges(false)}>Close</Button></ModalFooter>
          </Modal>
        )}
      </ModalTransition>
      <ModalTransition>
        {closing && (
          <Modal onClose={() => setClosing(false)} width="small">
            <ModalHeader><ModalTitle>Close this case?</ModalTitle></ModalHeader>
            <ModalBody>
              <p>{retentionNote(detail.retentionDays)}</p>
              <p>A closed case can no longer be changed or rebuilt.</p>
              {closeNote && <p role="alert">{closeNote}</p>}
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setClosing(false)}>Cancel</Button>
              <Button appearance="danger" isDisabled={closeBusy} onClick={() => void confirmClose()}>Close case</Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
      {pausing && <PauseControls pauses={c.pauses} regime={c.regime} disabled={closed} onSave={savePauses} onClose={() => setPausing(false)} />}
    </ReportContext.Provider>
  );
}
