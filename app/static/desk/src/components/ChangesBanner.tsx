import SectionMessage, { SectionMessageAction } from '@atlaskit/section-message';
import Lozenge from '@atlaskit/lozenge';

/** Shown on every step when pages in the case changed after the request: a count, the kinds, and a link to the list. */
export function ChangesBanner({ events, gone, onOpen }: { events: number; gone: number; onOpen: () => void }) {
  if (events <= 0) return null;
  const action = [<SectionMessageAction key="see" onClick={onOpen}>See what changed</SectionMessageAction>];
  return (
    <SectionMessage appearance={gone > 0 ? 'error' : 'warning'} title={`${events} ${events === 1 ? 'change' : 'changes'} since the request`} actions={action}>
      {gone > 0 ? <Lozenge appearance="removed">{`${gone} trashed or deleted`}</Lozenge> : null}
    </SectionMessage>
  );
}
