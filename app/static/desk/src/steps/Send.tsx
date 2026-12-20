import { useEffect, useState } from 'react';
import Button from '@atlaskit/button/new';
import Select from '@atlaskit/select';
import ProgressBar from '@atlaskit/progress-bar';
import SectionMessage, { SectionMessageAction } from '@atlaskit/section-message';
import { api, openUrl } from '../api';
import type { Workspace } from '../CaseWorkspace';
import { fmtTime, Loading } from '../components/common';
import { AskRovo, ROVO_TASKS } from '../components/AskRovo';
import { ProposalPanel } from '../components/ProposalPanel';
import { HelpTip } from '../components/Help';
import { STEP_PURPOSE } from '../lib/copy';
import { isOpenAmbiguity } from '../lib/review';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Send: what the pack will contain, the cover letter, then build it. */
export function SendStep({ ws }: { ws: Workspace }) {
  const c = ws.detail.case;
  const closed = c.status === 'closed';
  const { status, building, blockers, result } = ws.pack;
  const [spaces, setSpaces] = useState<{ key: string; name: string }[] | undefined>();
  const [spaceKey, setSpaceKey] = useState<string | undefined>();

  useEffect(() => { void ws.loadPackStatus(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [ws.caseId, ws.version]);

  const pageMissing = ws.pack.pageMissing || (status?.built && status.pageMissing);
  const needsSpace = !!status && (!status.built || !!pageMissing);
  useEffect(() => {
    if (!needsSpace || spaces) return;
    api.listSpaces().then(setSpaces, (e) => ws.report(e, "Could not list your spaces"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsSpace, spaces]);

  /** The build loop runs in the workspace (it survives a change of step); spaceKey is sent only for a new page. */
  const build = (createNew: boolean) => { void ws.buildPack(createNew ? spaceKey : undefined); };

  if (!status) return <Loading label="Checking the pack" />;

  const included = ws.items.filter((i) => i.decision === 'disclose').length;
  const withheld = ws.items.filter((i) => i.decision === 'withhold').length;
  const undecided = ws.items.filter((i) => i.decision === 'unreviewed').length;
  const toConfirm = ws.items.filter(isOpenAmbiguity).length;
  const changes = ws.detail.hold.events;
  const todo = [
    ...(undecided ? [`${plural(undecided, 'result')} still ${undecided === 1 ? 'needs' : 'need'} a decision in Review.`] : []),
    ...(toConfirm ? [`${plural(toConfirm, 'result')} still ${toConfirm === 1 ? 'needs' : 'need'} checking in Check.`] : []),
  ];

  const options = (spaces ?? []).map((s) => ({ label: s.key.startsWith('~') ? `${s.name} (personal space)` : s.name === s.key ? s.key : `${s.name} (${s.key})`, value: s.key }));
  const spacePicker = (
    <div style={{ minWidth: 260 }}>
      <div className="dd-section-title">Space for the pack page</div>
      <Select inputId="dd-pack-space" isLoading={!spaces} options={options} placeholder="Choose a space" value={options.find((o) => o.value === spaceKey) ?? null} onChange={(o) => setSpaceKey(o?.value)} />
      <div className="dd-subtlest" style={{ marginTop: 4 }}>Restricted to you and the case team.</div>
    </div>
  );
  const stale = status.built && status.stale;
  const blocked = todo.length > 0;
  const url = status.built && !pageMissing ? status.page?.url : undefined;

  return (
    <div className="dd-stack-lg">
      <div>
        <h2 className="dd-h2">Send</h2>
        <div className="dd-muted">{STEP_PURPOSE.Send}</div>
      </div>

      <div className="dd-card dd-stack">
        <h3 className="dd-section-title">What goes in the pack</h3>
        <dl className="dd-kv">
          <dt>For the requester</dt>
          <dd className="dd-row" style={{ gap: 6 }}>
            <span>Cover letter</span>
            <span aria-hidden>·</span>
            <span>{plural(included, 'result')} disclosed</span>
            <HelpTip label="Shown as they were on the request date, with other people's details hidden." />
            <span aria-hidden>·</span>
            <span>{plural(withheld, 'result')} withheld</span>
            <HelpTip label="Listed with the reason and none of the content." />
          </dd>
          <dt>Internal record (remove before sending)</dt>
          <dd>Search log, decisions and {changes ? plural(changes, 'change') : 'no changes'} since the request</dd>
        </dl>
        {status.built && status.packBuiltAt && <div className="dd-subtlest">Last built {fmtTime(status.packBuiltAt)}</div>}
      </div>

      <div className="dd-card dd-stack">
        <div className="dd-spread" style={{ alignItems: 'center' }}>
          <div>
            <h3 className="dd-section-title">Cover letter</h3>
            <div className="dd-subtlest">The requester gets this exactly as written, with nothing hidden.</div>
          </div>
          <AskRovo caseId={ws.caseId} task={ROVO_TASKS.letter} label="Ask Rovo to draft the cover letter" />
        </div>
        {c.coverLetter ? <div className="dd-letter">{c.coverLetter}</div> : (
          <div className="dd-muted">No cover letter yet. The pack will use a blank template.</div>
        )}
        <ProposalPanel caseId={ws.caseId} open active kinds={['cover-letter']} noLetterButton proposals={ws.proposals} items={ws.items}
          onResolve={(p, a) => void ws.resolveProposal(p, a)} onPoll={ws.refreshProposals} busy={false} />
      </div>

      <div className="dd-card dd-stack">
        {stale && <SectionMessage appearance="warning" title="The pack is out of date"><p style={{ margin: 0 }}>The old version stays in page history.</p></SectionMessage>}
        {status.built && status.pageError && <SectionMessage appearance="warning" title="Could not check the pack page"><p style={{ margin: 0 }}>{status.pageError}</p></SectionMessage>}
        {blocked && !closed && (
          <div>
            <div className="dd-section-title">Before you can build</div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>{todo.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}

        {pageMissing ? (
          <SectionMessage appearance="warning" title="The pack page is gone, or you cannot see it">
            <div className="dd-stack">
              {spacePicker}
              <div><Button appearance="primary" isDisabled={!spaceKey || !!building || closed || blocked} isLoading={!!building} onClick={() => build(true)}>Create a new pack page</Button></div>
            </div>
          </SectionMessage>
        ) : !status.built ? (
          <div className="dd-row" style={{ alignItems: 'flex-end' }}>
            {spacePicker}
            <Button appearance="primary" isDisabled={!spaceKey || !!building || closed || blocked} isLoading={!!building} onClick={() => build(true)}>Build the pack</Button>
          </div>
        ) : (
          <div className="dd-row">
            <Button appearance={stale ? 'primary' : 'default'} isDisabled={!!building || closed || blocked} isLoading={!!building} onClick={() => build(false)}>Update the pack</Button>
            {url && <Button appearance={stale ? 'default' : 'primary'} onClick={() => { openUrl(url).catch((e: unknown) => ws.report(e, "Could not open the pack page")); }}>Open the pack in Confluence</Button>}
          </div>
        )}
        {closed && <div className="dd-subtlest">Closed cases cannot be rebuilt.</div>}

        {building && (
          <div className="dd-stack">
            <ProgressBar value={building.total ? Math.min(1, building.checked / building.total) : 0} isIndeterminate={building.phase === 'build' || !building.total} ariaLabel="Pack progress" />
            <div className="dd-subtlest">{building.phase === 'drift' ? `Checking for changes first: ${building.checked} of ${building.total}` : 'Writing the pack page...'}</div>
          </div>
        )}
        {blockers && (
          <SectionMessage appearance="warning" title="The pack cannot be built yet"
            actions={[<SectionMessageAction key="dismiss" onClick={ws.dismissBlockers}>Dismiss</SectionMessageAction>]}>
            <ul style={{ margin: 0, paddingLeft: 18 }}>{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
          </SectionMessage>
        )}
        {result && (
          <SectionMessage appearance="success" title="Pack built">
            <p style={{ margin: 0 }}>{plural(result.disclosed, 'result')} disclosed, {result.withheld} withheld, {result.unavailable} unavailable from the request date.</p>
          </SectionMessage>
        )}
        {status.built && url && <p className="dd-muted" style={{ margin: 0 }}>To send it, export the page (••• then Export) and keep only the part from “For the requester” to “Internal record”.</p>}
      </div>
    </div>
  );
}
