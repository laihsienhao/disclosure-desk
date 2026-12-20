import type { ReactNode } from 'react';
import Button from '@atlaskit/button/new';

/** What a new user sees before there is anything to open: three things to do, in order. */
export function FirstRun({ access, refusal, onNewCase }: { access: 'no-group' | 'ok'; refusal?: string; onNewCase?: () => void }) {
  const groupDone = access === 'ok';
  const items: { title: string; detail: ReactNode; done: boolean }[] = [
    {
      title: 'A Confluence admin chooses the case team',
      detail: <>Confluence settings, then Disclosure Desk in the sidebar.</>,
      done: groupDone,
    },
    {
      title: 'Load the sample case',
      detail: <>On the same settings page, pick a space and select Load sample.</>,
      done: false,
    },
    {
      title: 'Open the sample case',
      detail: <>Come back here and open the case for Jordan Rivers.</>,
      done: false,
    },
  ];
  return (
    <section className="dd-card dd-stack" aria-labelledby="dd-firstrun">
      <div>
        <h2 id="dd-firstrun" className="dd-h2">{groupDone ? 'No cases yet' : 'Set up Disclosure Desk'}</h2>
        {groupDone && <p className="dd-muted" style={{ margin: '4px 0 0' }}>Try the sample case first, or create a case when a request arrives.</p>}
      </div>
      <ol className="dd-checklist">
        {items.map((it, i) => (
          <li key={it.title} data-done={it.done}>
            <span className="dd-checkmark" aria-hidden>{it.done ? '✓' : i + 1}</span>
            <div>
              <div className="dd-checktitle">{it.title}{it.done && <span className="dd-sr"> (done)</span>}</div>
              <div className="dd-muted">{it.detail}</div>
            </div>
          </li>
        ))}
      </ol>
      {onNewCase && <div><Button appearance="primary" onClick={onNewCase}>New case</Button></div>}
      {refusal && <div className="dd-subtlest">{refusal}</div>}
    </section>
  );
}
