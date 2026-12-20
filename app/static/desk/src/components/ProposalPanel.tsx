import { useEffect, useRef } from 'react';
import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import Tooltip from '@atlaskit/tooltip';
import type { ItemSummary, Proposal } from '../lib/types';
import { AskRovo, ROVO_TASKS } from './AskRovo';

export const KIND: Record<Proposal['kind'], string> = { alias: 'Alias', 'not-subject': 'Not about this person', exemption: 'Exemption', 'cover-letter': 'Cover letter' };
/** The card's heading: every suggestion says it comes from Rovo. */
export const SUGGESTS: Record<Proposal['kind'], string> = { alias: 'Rovo suggests an alias', 'not-subject': 'Rovo suggests this is about someone else', exemption: 'Rovo suggests an exemption', 'cover-letter': 'Rovo suggests a cover letter' };
export const POLL_MS = 3000;
/** What Accept does, shown on hover or focus. */
const ACCEPT_TIP: Record<Proposal['kind'], string> = {
  alias: 'Adds this name and searches for it',
  'not-subject': 'Marks the result as not about this person',
  exemption: 'Withholds the result with this exemption',
  'cover-letter': 'Uses this as the cover letter',
};
/** Display caps (the actions already cap quotes at 500 and rationales at 1,000 characters; older or odd records are clipped here too). */
export const QUOTE_MAX = 500;
export const RATIONALE_MAX = 1000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** An item suggestion whose evidence is hidden from this reader cannot be accepted by them (the server refuses too). */
const itemHidden = (x: Proposal) => !!x.itemId && !!x.evidenceHidden;

interface Props {
  caseId: string;
  open: boolean;
  /** The Review tab is visible: polling runs only while open AND active. */
  active?: boolean;
  onToggle?: () => void;
  proposals: Proposal[];
  items: ItemSummary[];
  focusedId?: string | undefined;
  onFocus?: (id: string) => void;
  onSelectItem?: (contentId: string) => void;
  /** Only these kinds are listed (the rest show next to their item). */
  kinds?: Proposal['kind'][];
  /** Show the a/r key hints. */
  hints?: boolean;
  onResolve: (p: Proposal, accept: boolean) => void;
  /** Hide the cover-letter button (it lives on the Send step). */
  noLetterButton?: boolean;
  /** Reloads the proposals (through the serial queue). Called every 3 s while the panel is open. */
  onPoll: () => Promise<void>;
  busy: boolean;
}

/** "Rovo suggests": the agent's stored proposals. Only a reviewer accepts them; nothing is applied automatically. */
export function ProposalPanel(p: Props) {
  const polling = useRef(false);
  const poll = useRef(p.onPoll);
  poll.current = p.onPoll;
  const live = p.open && p.active !== false;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => {
      if (polling.current) return; // never stack polls behind a slow call
      polling.current = true;
      void poll.current().finally(() => { polling.current = false; });
    }, POLL_MS);
    return () => clearInterval(t);
  }, [live]);

  const mine = p.kinds ? p.proposals.filter((x) => p.kinds!.includes(x.kind)) : p.proposals;
  const pending = mine.filter((x) => x.status === 'pending');
  const done = mine.filter((x) => x.status !== 'pending').slice(-5).reverse();
  // A panel limited to some kinds has nothing to say when there are none of them.
  if (p.kinds && mine.length === 0) return null;
  const title = (id?: string) => p.items.find((i) => i.contentId === id)?.title ?? id ?? '';

  return (
    <section className="dd-card dd-stack" aria-label="Rovo suggests">
      <div className="dd-spread" style={{ alignItems: 'center' }}>
        <div className="dd-row">
          <h3 className="dd-section-title" style={{ margin: 0 }}>Rovo suggests</h3>
          {pending.length > 0 && <Lozenge appearance="new">{pending.length} waiting</Lozenge>}
          
        </div>
        <div className="dd-row">
          {!p.noLetterButton && <AskRovo caseId={p.caseId} task={ROVO_TASKS.letter} label="Ask Rovo to draft the cover letter" />}
          {p.onToggle && <Button spacing="compact" appearance="subtle" onClick={p.onToggle}>{p.open ? 'Hide' : 'Show'}</Button>}
        </div>
      </div>
      {p.open && (
        <>
          {pending.length === 0 && <div className="dd-muted">No suggestions from Rovo yet.</div>}
          {pending.map((x) => (
            <SuggestionCard key={x.id} x={x} focused={x.id === p.focusedId} hints={p.hints} busy={p.busy} itemTitle={x.itemId ? title(x.itemId) : undefined}
              onFocus={() => p.onFocus?.(x.id)} onSelectItem={p.onSelectItem} onResolve={p.onResolve} />
          ))}
          {done.length > 0 && (
            <div className="dd-subtlest">Recent: {done.map((x) => `${KIND[x.kind]} ${x.status}`).join(' · ')}</div>
          )}
        </>
      )}
    </section>
  );
}

interface CardProps { x: Proposal; focused?: boolean; hints?: boolean; busy: boolean; itemTitle?: string | undefined; onFocus?: () => void; onSelectItem?: ((id: string) => void) | undefined; onResolve: (p: Proposal, accept: boolean) => void }

/** One Rovo suggestion with Accept and Reject. Only a reviewer accepts; nothing is applied automatically. */
export function SuggestionCard({ x, focused, hints, busy, itemTitle, onFocus, onSelectItem, onResolve }: CardProps) {
  return (
    <div className="dd-proposal" data-focused={!!focused} onClick={onFocus}>
      <div className="dd-spread" style={{ alignItems: 'center' }}>
        <div className="dd-row">
          <strong>{SUGGESTS[x.kind]}</strong>
          {x.kind === 'alias' && <strong>“{x.payload.alias}”</strong>}
          {x.kind === 'exemption' && <strong>{x.payload.exemptionType}</strong>}
          {x.itemId && onSelectItem && <Button spacing="compact" appearance="subtle" onClick={(e) => { e.stopPropagation(); onSelectItem(x.itemId!); }}>{itemTitle}</Button>}
        </div>
        <div className="dd-row">
          <Tooltip content={ACCEPT_TIP[x.kind]}>
            <Button spacing="compact" appearance="primary" isDisabled={busy || itemHidden(x)} onClick={(e) => { e.stopPropagation(); onResolve(x, true); }}>Accept{hints && focused ? ' (a)' : ''}</Button>
          </Tooltip>
          <Button spacing="compact" isDisabled={busy} onClick={(e) => { e.stopPropagation(); onResolve(x, false); }}>Reject{hints && focused ? ' (r)' : ''}</Button>
        </div>
      </div>
      {/* Model-supplied text is rendered as plain React text (never HTML). The quote was checked to be in the
          item's request-time text, and third-party details in it carry the item's redaction. */}
      {x.payload.quote && (
        <figure className="dd-evidence" aria-label="Quoted evidence">
          <figcaption className="dd-subtlest">Quote from the page on the request date.</figcaption>
          <blockquote className="dd-quote">{clip(x.payload.quote, QUOTE_MAX)}</blockquote>
        </figure>
      )}
      {x.evidenceHidden && <div className="dd-subtlest" role="note">{x.evidenceHidden}{itemHidden(x) ? ' Only someone who can open the page can accept it.' : ''}</div>}
      {x.payload.rationale && <div className="dd-muted"><span className="dd-subtlest">Rovo's reason: </span>{clip(x.payload.rationale, RATIONALE_MAX)}</div>}
      {x.kind === 'cover-letter' && x.payload.text && <div className="dd-letter" style={{ maxHeight: 160, marginTop: 6 }}>{x.payload.text}</div>}
    </div>
  );
}
