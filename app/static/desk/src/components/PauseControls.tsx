import { useState } from 'react';
import Button from '@atlaskit/button/new';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition } from '@atlaskit/modal-dialog';
import Textfield from '@atlaskit/textfield';
import Select from '@atlaskit/select';
import Lozenge from '@atlaskit/lozenge';
import { todayIso } from '../lib/due';
import type { Pause, Regime } from '../lib/types';
import { ErrorMessage } from './common';
import { HelpTip } from './Help';

const KINDS: { label: string; value: Pause['kind'] }[] = [
  { label: 'Identity check', value: 'id' },
  { label: 'Clarification', value: 'clarification' },
  { label: 'Fee', value: 'fee' },
];
const kindLabel = (k: Pause['kind']) => KINDS.find((x) => x.value === k)?.label ?? k;

/** Pause list editor: request a pause, record the reply. Saves the whole list (setPause). */
export function PauseControls({ pauses, regime, disabled, onSave, onClose }: { pauses: Pause[]; regime: Regime; disabled: boolean; onSave: (p: Pause[]) => Promise<void>; onClose: () => void }) {
  const [list, setList] = useState<Pause[]>(pauses);
  const [kind, setKind] = useState<Pause['kind']>('id');
  const [requestedOn, setRequestedOn] = useState(todayIso());
  // Reply dates being typed, per pause index. Nothing is committed until "Record reply" is pressed.
  const [replyDraft, setReplyDraft] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setBusy(true); setError(undefined);
    try { await onSave(list); onClose(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <ModalTransition>
      <Modal onClose={onClose} width="medium">
        <ModalHeader><ModalTitle>Pause the clock</ModalTitle></ModalHeader>
        <ModalBody>
          <div className="dd-stack">
            {error !== undefined && <ErrorMessage error={error} title="Pauses not saved" />}
            <div className="dd-row" style={{ gap: 2 }}>
              <span className="dd-muted">The deadline can stop while you wait for the requester.</span>
              <HelpTip label={regime === 'EU'
                ? 'Under EU GDPR an identity check, or asking the requester to specify what they want when you hold a lot of information about them, adds the days it was open. A fee wait is recorded but does not stop the clock.'
                : 'Under UK GDPR the month runs from the latest of receipt, the ID reply and the fee reply. A clarification pause adds the days it was open.'} />
            </div>
            {list.length === 0 && <div className="dd-subtlest">No pauses.</div>}
            {list.map((p, i) => (
              <div key={i} className="dd-row" style={{ justifyContent: 'space-between' }}>
                <div className="dd-row">
                  <Lozenge appearance={p.receivedOn ? 'default' : 'moved'}>{p.receivedOn ? 'Answered' : 'Waiting'}</Lozenge>
                  <span>{kindLabel(p.kind)}: asked {p.requestedOn}{p.receivedOn ? `, reply ${p.receivedOn}` : ''}</span>
                </div>
                <div className="dd-row">
                  {!p.receivedOn && (
                    <Textfield type="date" aria-label="Reply received on" width="small" value={replyDraft[i] ?? todayIso()}
                      onChange={(e) => { const v = (e.target as HTMLInputElement).value; setReplyDraft((d) => ({ ...d, [i]: v })); }} />
                  )}
                  {!p.receivedOn && (
                    <Button spacing="compact" isDisabled={!(replyDraft[i] ?? todayIso())}
                      onClick={() => { const v = replyDraft[i] ?? todayIso(); setList(list.map((x, j) => (j === i ? { ...x, receivedOn: v } : x))); }}>Record reply</Button>
                  )}
                  <Button spacing="compact" appearance="subtle" onClick={() => setList(list.filter((_, j) => j !== i))}>Remove</Button>
                </div>
              </div>
            ))}
            <div className="dd-row" style={{ alignItems: 'flex-end' }}>
              <div style={{ minWidth: 180 }}>
                <div className="dd-section-title">Waiting for</div>
                <Select inputId="dd-pause-kind" options={KINDS} value={KINDS.find((k) => k.value === kind)} onChange={(o) => o && setKind(o.value)} />
              </div>
              <div>
                <div className="dd-section-title">Asked on</div>
                <Textfield type="date" aria-label="Asked on" value={requestedOn} onChange={(e) => setRequestedOn((e.target as HTMLInputElement).value)} />
              </div>
              <Button isDisabled={!requestedOn} onClick={() => setList([...list, { kind, requestedOn }])}>Add pause</Button>
            </div>
            {regime === 'EU' && kind === 'fee' && <div className="dd-subtlest">Under EU GDPR a fee wait does not stop the clock.</div>}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>Cancel</Button>
          <Button appearance="primary" isDisabled={disabled} isLoading={busy} onClick={() => void save()}>Save pauses</Button>
        </ModalFooter>
      </Modal>
    </ModalTransition>
  );
}
