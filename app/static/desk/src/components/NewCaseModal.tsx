import { useState } from 'react';
import Button from '@atlaskit/button/new';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition } from '@atlaskit/modal-dialog';
import Textfield from '@atlaskit/textfield';
import Select from '@atlaskit/select';
import { api } from '../api';
import { todayIso } from '../lib/due';
import { ErrorMessage } from './common';
import { SubjectFields, emptySubjectForm, toSubject, type SubjectForm } from './SubjectFields';

const REGIMES = [{ label: 'UK GDPR (DPA 2018)', value: 'UK' as const }, { label: 'EU GDPR', value: 'EU' as const }];

export function NewCaseModal({ onClose, onCreated }: { onClose: () => void; onCreated: (caseId: string) => void }) {
  const [form, setForm] = useState<SubjectForm>(emptySubjectForm());
  const [receivedOn, setReceivedOn] = useState(todayIso());
  const [regime, setRegime] = useState<'UK' | 'EU' | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const submit = async () => {
    setBusy(true); setError(undefined);
    try {
      const c = await api.createCase({ subject: toSubject(form), receivedOn, ...(regime ? { regime } : {}) });
      onCreated(c.id);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  return (
    <ModalTransition>
      <Modal onClose={onClose} width="large">
        <ModalHeader><ModalTitle>New subject access request</ModalTitle></ModalHeader>
        <ModalBody>
          <div className="dd-stack">
            {error !== undefined && <ErrorMessage error={error} title="The case was not created" />}
            <SubjectFields value={form} onChange={setForm} />
            <div className="dd-row" style={{ alignItems: 'flex-end', gap: 16 }}>
              <label style={{ flex: 1 }}>
                <div className="dd-section-title">Request received on</div>
                <Textfield type="date" value={receivedOn} onChange={(e) => setReceivedOn((e.target as HTMLInputElement).value)} aria-label="Request received on" />
              </label>
              <label style={{ flex: 1 }}>
                <div className="dd-section-title">Law</div>
                <Select inputId="dd-regime" options={REGIMES} placeholder="Site default" isClearable
                  value={REGIMES.find((r) => r.value === regime) ?? null} onChange={(o) => setRegime(o?.value)} />
              </label>
            </div>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button appearance="subtle" onClick={onClose}>Cancel</Button>
          <Button appearance="primary" isLoading={busy} isDisabled={!form.fullNames.trim() || !receivedOn} onClick={() => void submit()}>Create case</Button>
        </ModalFooter>
      </Modal>
    </ModalTransition>
  );
}
