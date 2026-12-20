import { useEffect, useState } from 'react';
import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import Badge from '@atlaskit/badge';
import Tooltip from '@atlaskit/tooltip';
import ProgressBar from '@atlaskit/progress-bar';
import SectionMessage from '@atlaskit/section-message';
import Textfield from '@atlaskit/textfield';
import { api } from '../api';
import type { HoldEvent, SearchRun } from '../lib/types';
import { isGone } from '../lib/review';
import { STEP_PURPOSE } from '../lib/copy';
import type { Workspace } from '../CaseWorkspace';
import { fmtTime, Loading } from '../components/common';
import { SubjectFields, fromSubject, toSubject, type SubjectForm } from '../components/SubjectFields';
import { AskRovo, ROVO_TASKS } from '../components/AskRovo';
import { ProposalPanel } from '../components/ProposalPanel';
import { HelpTip } from '../components/Help';

const PERSONAL = /^~/;

export function SearchStep({ ws }: { ws: Workspace }) {
  const c = ws.detail.case;
  const closed = c.status === 'closed';
  const [runs, setRuns] = useState<SearchRun[] | undefined>();
  const [editing, setEditing] = useState<SubjectForm | undefined>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let live = true;
    api.listSearchRuns(ws.caseId).then((r) => { if (live) setRuns(r); }, (e) => ws.report(e, "Could not load the search log"));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.caseId, ws.version]);

  const save = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      await api.setSubject(ws.caseId, toSubject(editing));
      setEditing(undefined); setSaved(true);
      await ws.refreshCase();
    } catch (e) { ws.report(e, 'The names and IDs were not saved'); } finally { setSaving(false); }
  };

  const latest = runs?.[runs.length - 1];
  const s = ws.search;
  const s0 = c.subject;

  const searchedBefore = !!runs?.length;
  const who = s0.fullNames[0] ?? 'the requester';
  return (
    <div className="dd-stack-lg">
      <div className="dd-stack">
        <div className="dd-spread" style={{ alignItems: 'center' }}>
          <div>
            <h2 className="dd-h2">Search</h2>
            <div className="dd-muted">{STEP_PURPOSE.Search}</div>
          </div>
          <div className="dd-row">
            <Button appearance={searchedBefore && !saved ? 'default' : 'primary'} isDisabled={closed || s.running} isLoading={s.running} onClick={() => { setSaved(false); void ws.runSearch(); }}>{searchedBefore ? 'Run the search again' : 'Run the search'}</Button>
          </div>
        </div>
        {s.running && (
          <div className="dd-stack">
            <ProgressBar value={s.total ? Math.min(1, s.processed / s.total) : 0} isIndeterminate={!s.total} ariaLabel="Search progress" />
            <div className="dd-subtlest">{s.phase === 'items' ? `Saving pages: ${s.processed} of ${s.total}` : `Searching: ${s.processed} of ${s.total || '...'}`}</div>
          </div>
        )}
        {!s.running && s.lastNew !== undefined && <div className="dd-muted">Search finished: {s.lastNew} new {s.lastNew === 1 ? 'result' : 'results'}.</div>}
        {searchedBefore && !s.running && s.lastNew === undefined && (
          <div className="dd-muted">{ws.items.length} {ws.items.length === 1 ? 'result' : 'results'} found.</div>
        )}
        {searchedBefore && <div><AskRovo caseId={ws.caseId} task={ROVO_TASKS.widen} label={`Ask Rovo to find aliases for ${who}`} /></div>}
        <ProposalPanel caseId={ws.caseId} open active kinds={['alias']} noLetterButton proposals={ws.proposals} items={ws.items}
          onResolve={(p, a) => void ws.resolveProposal(p, a)} onPoll={ws.refreshProposals} busy={false} />
      </div>

      {!runs ? <Loading label="Loading the search log" /> : latestCoverage(runs, latest)}

      <div className="dd-card dd-stack">
        <div className="dd-spread">
          <h3 className="dd-section-title">Who to search for</h3>
          {!editing && <Button spacing="compact" isDisabled={closed || s.running} onClick={() => { setEditing(fromSubject(c.subject)); setSaved(false); }}>Edit names and IDs</Button>}
        </div>
        {editing ? (
          <>
            <SubjectFields value={editing} onChange={setEditing} />
            <div className="dd-row">
              <Button appearance="primary" isLoading={saving} isDisabled={!editing.fullNames.trim()} onClick={() => void save()}>Save names and IDs</Button>
              <Button appearance="subtle" onClick={() => setEditing(undefined)}>Cancel</Button>
            </div>
          </>
        ) : (
          <dl className="dd-kv">
            <dt>Full names</dt><dd>{s0.fullNames.join(', ')}</dd>
            <dt>Aliases</dt><dd>{s0.aliases.length ? s0.aliases.join(', ') : <span className="dd-subtlest">None</span>}</dd>
            <dt>Emails</dt><dd>{s0.emails.length ? s0.emails.join(', ') : <span className="dd-subtlest">None</span>}</dd>
            <dt>IDs</dt><dd>{s0.ids.length ? s0.ids.join(', ') : <span className="dd-subtlest">None</span>}</dd>
            <dt>First name</dt><dd>{s0.firstName || <span className="dd-row" style={{ gap: 2 }}><span className="dd-subtlest">Not set</span><HelpTip label="Results that match only a first name are skipped." /></span>}</dd>
            <dt>Confluence account</dt><dd>{s0.accountId ? <span className="dd-mono">{s0.accountId}</span> : <span className="dd-subtlest">None</span>}</dd>
          </dl>
        )}
        {saved && <SectionMessage appearance="information"><p style={{ margin: 0 }}>Saved. Run the search again to include the new names and IDs.</p></SectionMessage>}
      </div>

      <OtherPeople ws={ws} />

      {runs && runs.length > 0 && (
        <details className="dd-card">
          <summary style={{ cursor: 'pointer', fontWeight: 653 }}>Search log ({runs.length} {runs.length === 1 ? 'run' : 'runs'})</summary>
          <div className="dd-stack" style={{ marginTop: 12 }}>
            {[...runs].reverse().map((r) => (
              <details key={r.id} open={r === latest}>
                <summary style={{ cursor: 'pointer' }}>
                  <strong>{fmtTime(r.at)}</strong> <span className="dd-muted">· {r.queries.length} searches · {r.newItems} new</span>
                </summary>
                <table className="dd-table" style={{ marginTop: 8 }}>
                  <thead><tr><th>Search (CQL)</th><th style={{ width: 90 }}>Results</th></tr></thead>
                  <tbody>
                    {r.queries.map((q, i) => (
                      <tr key={i}><td className="dd-mono" style={{ wordBreak: 'break-all' }}>{q.cql}</td><td>{q.hits}{q.capped && <> <Lozenge appearance="moved">more exist</Lozenge></>}</td></tr>
                    ))}
                  </tbody>
                </table>
                {r.note && <p className="dd-subtlest" style={{ whiteSpace: 'pre-wrap' }}>{r.note}</p>}
              </details>
            ))}
          </div>
        </details>
      )}

      <div id="dd-changes"><ChangesSection ws={ws} /></div>
    </div>
  );
}

const latestCoverage = (runs: SearchRun[], latest: SearchRun | undefined) =>
  runs.length === 0 || !latest ? null : <Coverage run={latest} />;

/** Third-party names the search cannot learn from authors or @mentions. Add-only; adding a name only ever redacts more. */
function OtherPeople({ ws }: { ws: Workspace }) {
  const c = ws.detail.case;
  const people = ws.detail.extraPeople ?? [];
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const names = text.split(/[;\n]/).map((n) => n.trim()).filter(Boolean);
  const add = async () => {
    setSaving(true);
    try {
      await api.addKnownPeople(ws.caseId, names);
      setText('');
      await ws.refreshCase();
    } catch (e) { ws.report(e, 'The names were not added'); } finally { setSaving(false); }
  };
  return (
    <div className="dd-card dd-stack">
      <div className="dd-row" style={{ gap: 2 }}>
        <h3 className="dd-section-title" style={{ margin: 0 }}>Other people's names</h3>
        <HelpTip label="Authors, editors and @mentioned people are hidden already. Add anyone else named in the text so their names are hidden too." />
      </div>
      <div>{people.length ? people.join(', ') : <span className="dd-subtlest">None added</span>}</div>
      {c.status !== 'closed' && (
        <div className="dd-stack">
          <div className="dd-row">
            <div style={{ flex: 1, minWidth: 240 }}><Textfield aria-label="Names to add, one per line or separated by semicolons" placeholder="Sam Patel; Priya Nair" value={text} onChange={(e) => setText((e.target as HTMLInputElement).value)} /></div>
            <Button isLoading={saving} isDisabled={!names.length} onClick={() => void add()}>Add names</Button>
          </div>
          {names.length > 0 && <div className="dd-subtlest">Names cannot be removed after they are added.</div>}
        </div>
      )}
    </div>
  );
}

function Coverage({ run }: { run: SearchRun }) {
  const cov = run.coverage;
  const personal = cov.searchedSpaces.filter((k) => PERSONAL.test(k)).length;
  const shared = cov.searchedSpaces.filter((k) => !PERSONAL.test(k));
  return (
    <div className="dd-card dd-stack">
      <h3 className="dd-section-title">Where the last search looked</h3>
      <div className="dd-row" style={{ gap: 24 }}>
        <div><div className="dd-subtlest">Spaces searched</div><div style={{ fontSize: 20, fontWeight: 653 }}>{cov.searchedSpaces.length}</div></div>
        <div><div className="dd-subtlest">Spaces you cannot see</div><div style={{ fontSize: 20, fontWeight: 653, color: cov.gapSpaces.length ? 'var(--ds-text-warning, #A54800)' : undefined }}>{cov.gapSpaces.length}</div></div>
        <div><div className="dd-subtlest">Skipped</div><div style={{ fontSize: 20, fontWeight: 653 }}>{cov.outOfScope.length}</div></div>
      </div>
      <p className="dd-subtlest" style={{ margin: 0 }}>Attachments are not searched, so check them yourself.</p>
      <div className="dd-row">{shared.map((k) => <Lozenge key={k}>{k}</Lozenge>)}{personal > 0 && <span className="dd-subtlest">+ {personal} personal spaces</span>}</div>
      {cov.gapSpaces.length > 0 && (
        <SectionMessage appearance="warning" title="Spaces you cannot see">
          <p style={{ margin: 0 }}>Ask a case-team member who can see them to run the search too.</p>
          <div className="dd-row" style={{ marginTop: 8 }}>{cov.gapSpaces.map((k) => <Lozenge key={k} appearance="moved">{PERSONAL.test(k) ? 'personal space' : k}</Lozenge>)}</div>
        </SectionMessage>
      )}
      {cov.outOfScope.length > 0 && (
        <ul style={{ margin: 0 }}>{cov.outOfScope.map((o, i) => <li key={i}><strong>{o.space}</strong>: {o.reason}</li>)}</ul>
      )}
    </div>
  );
}

function describe(e: HoldEvent): { label: string; appearance: 'default' | 'moved' | 'removed' } {
  if (e.kind === 'edited') return { label: 'Edited', appearance: 'moved' };
  if (e.kind === 'trashed') return { label: 'Trashed', appearance: 'removed' };
  if (e.kind === 'deleted') return { label: 'Deleted', appearance: 'removed' };
  if (e.gone === 'trashed') return { label: 'In the trash', appearance: 'removed' };
  if (e.gone === 'missing') return { label: 'Missing', appearance: 'removed' };
  return { label: 'Changed', appearance: 'moved' };
}

/** Changes since the request: what happened to the pages in this case after the request, newest first. */
export function ChangesSection({ ws, inDialog = false }: { ws: Workspace; inDialog?: boolean }) {
  const [events, setEvents] = useState<HoldEvent[] | undefined>();
  useEffect(() => {
    let live = true;
    api.listHoldEvents(ws.caseId).then((e) => { if (live) setEvents(e); }, (e) => ws.report(e, "Could not load the changes"));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.caseId, ws.version]);

  const title = (id: string) => ws.items.find((i) => i.contentId === id)?.title ?? `content ${id}`;
  // Whether a request-time copy is held NOW comes from the item (event.snapshotted only says what was true when the event was written).
  const held = (id: string) => !!ws.items.find((i) => i.contentId === id)?.held;
  if (!events) return <Loading label="Loading the changes" />;
  const closed = ws.detail.case.status === 'closed';

  return (
    <div className="dd-stack">
      <div className="dd-row">
        {!inDialog && <h3 className="dd-section-title" style={{ margin: 0 }}>Changes since the request</h3>}
        {events.length > 0 && <Badge appearance={events.some(isGone) ? 'important' : 'primary'}>{events.length}</Badge>}
        {closed && <Tooltip content="This case is closed, so changes are no longer tracked."><span tabIndex={0}><Lozenge>Not tracked</Lozenge></span></Tooltip>}
      </div>
      {events.length === 0 ? <div className="dd-muted">Nothing has changed since the request.</div> : (
        <ol className="dd-timeline" aria-label="Changes since the request, newest first">
          {[...events].reverse().map((e) => {
            const d = describe(e);
            const copy = held(e.contentId);
            return (
              <li key={e.id} data-gone={isGone(e)}>
                <div className="dd-row">
                  <Lozenge appearance={d.appearance}>{d.label}</Lozenge>
                  <strong>{title(e.contentId)}</strong>
                  <Tooltip content={e.kind === 'detected-on-load' ? 'Found when the case was opened' : 'Reported by Confluence'}>
                    <span className="dd-subtlest" tabIndex={0}>{fmtTime(e.at)}</span>
                  </Tooltip>
                </div>
                <div className="dd-row" style={{ gap: 6 }}>
                  <span className="dd-subtlest">{e.toVersion ? `v${e.fromVersion} to v${e.toVersion}` : `v${e.fromVersion}`}</span>
                  {copy ? <Lozenge appearance="success">Copy kept</Lozenge>
                    : isGone(e) ? <Tooltip content="The pack will say this page is unavailable."><span tabIndex={0}><Lozenge appearance="removed">No copy kept</Lozenge></span></Tooltip>
                      : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
