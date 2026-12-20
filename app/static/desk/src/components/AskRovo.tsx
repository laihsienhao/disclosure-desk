import { useContext, useEffect, useRef, useState } from 'react';
import Button from '@atlaskit/button/new';
import Spinner from '@atlaskit/spinner';
import { openRovo } from '../api';
import { RovoContext, useReport } from './common';

/**
 * How long the button shows "Opening Rovo…" after a click. rovo.open() returns at once, but the Rovo panel
 * posts the prompt about 10 s later, and the app cannot speed that up. Until then the button stays disabled,
 * so the click visibly did something and a second click cannot open a duplicate chat.
 */
export const ROVO_OPENING_MS = 10_000;

const OpeningSpinner = () => <Spinner size="small" />;

/**
 * Opens the Disclosure Assistant with the case id in the prompt. Hidden when
 * Rovo is not available here; if opening fails, the error is shown and the buttons are hidden.
 */
export function AskRovo({ caseId, task, label = 'Ask Rovo' }: { caseId: string; task: string; label?: string }) {
  const { available, disable } = useContext(RovoContext);
  const report = useReport();
  const [opening, setOpening] = useState(false);
  const busy = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  if (!available) return null;
  const click = async () => {
    if (busy.current) return;
    busy.current = true;
    setOpening(true);
    timer.current = setTimeout(() => { timer.current = undefined; busy.current = false; setOpening(false); }, ROVO_OPENING_MS);
    try {
      await openRovo(`Case ${caseId}: ${task}`);
    } catch (e) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = undefined; busy.current = false; setOpening(false);
      report(e, 'Rovo could not be opened');
      disable();
    }
  };
  return (
    <Button appearance="rovo" isDisabled={opening} {...(opening ? { iconBefore: OpeningSpinner } : {})} onClick={() => void click()}>
      {opening ? 'Opening Rovo…' : label}
    </Button>
  );
}

export const ROVO_TASKS = {
  widen: 'widen the search. Look at the subject context and propose aliases the content uses for the subject.',
  ambiguous: 'check the ambiguous first-name hits and propose which ones are not about the subject, quoting evidence.',
  exemptions: 'suggest exemptions for items that may need withholding, using only the listed exemption types.',
  letter: 'draft the cover letter with every Art. 15(1) element, then save it as a draft for review.',
};
