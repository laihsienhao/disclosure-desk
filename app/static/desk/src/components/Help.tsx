import { useState, type ReactNode } from 'react';
import { IconButton } from '@atlaskit/button/new';
import Popup from '@atlaskit/popup';
import QuestionCircleIcon from '@atlaskit/icon/core/question-circle';

/** A question-mark button whose tooltip holds secondary detail, so the page itself stays short. */
export function HelpTip({ label }: { label: string }) {
  return <IconButton icon={QuestionCircleIcon} label={label} appearance="subtle" spacing="compact" shape="circle" isTooltipDisabled={false} />;
}

/** A question-mark button that opens a small dialog (Escape or a click outside closes it and focus returns to the button). */
export function HelpPopup({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popup
      isOpen={open}
      onClose={() => setOpen(false)}
      placement="bottom-start"
      role="dialog"
      label={label}
      shouldReturnFocus
      content={() => (
        <div className="dd-popup">
          <div className="dd-popup-title">{label}</div>
          {children}
        </div>
      )}
      trigger={(t) => (
        <IconButton {...t} icon={QuestionCircleIcon} label={label} appearance="subtle" spacing="compact" shape="circle" isSelected={open} onClick={() => setOpen((o) => !o)} />
      )}
    />
  );
}
