import Textfield from '@atlaskit/textfield';
import type { SubjectProfile } from '../lib/types';

/** Comma- or newline-separated lists in the form; the resolver validates everything again. */
export interface SubjectForm { fullNames: string; aliases: string; emails: string; ids: string; firstName: string; accountId: string }

const split = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
export const emptySubjectForm = (): SubjectForm => ({ fullNames: '', aliases: '', emails: '', ids: '', firstName: '', accountId: '' });
export const fromSubject = (s: SubjectProfile): SubjectForm => ({
  fullNames: s.fullNames.join(', '), aliases: s.aliases.join(', '), emails: s.emails.join(', '), ids: s.ids.join(', '), firstName: s.firstName ?? '', accountId: s.accountId ?? '',
});
export function toSubject(f: SubjectForm): SubjectProfile {
  return {
    fullNames: split(f.fullNames), aliases: split(f.aliases), emails: split(f.emails), ids: split(f.ids),
    ...(f.firstName.trim() ? { firstName: f.firstName.trim() } : {}),
    ...(f.accountId.trim() ? { accountId: f.accountId.trim() } : {}),
  };
}

const FIELDS: { key: keyof SubjectForm; label: string; help?: string; placeholder?: string }[] = [
  { key: 'fullNames', label: 'Full names', help: 'Separate several with commas.', placeholder: 'Jordan Rivers' },
  { key: 'aliases', label: 'Aliases', placeholder: 'JR, the new QA lead' },
  { key: 'emails', label: 'Email addresses', help: 'Matched exactly.', placeholder: 'jordan.rivers@example.com' },
  { key: 'ids', label: 'Employee or customer IDs', placeholder: 'E-10442' },
  { key: 'firstName', label: 'First name', help: 'Results that match only this name go to Check.', placeholder: 'Jordan' },
  { key: 'accountId', label: 'Atlassian account ID (if they use this site)', help: 'Finds their pages, edits and @mentions.', placeholder: '712020:…' },
];

export function SubjectFields({ value, onChange }: { value: SubjectForm; onChange: (v: SubjectForm) => void }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
      {FIELDS.map((f) => (
        <label key={f.key}>
          <div className="dd-section-title">{f.label}</div>
          <Textfield value={value[f.key]} placeholder={f.placeholder} aria-label={f.label}
            onChange={(e) => {
              const v = (e.target as HTMLInputElement).value;
              const next = { ...value, [f.key]: v };
              // Suggest the first name from the first full name until the reviewer edits it.
              if (f.key === 'fullNames' && (!value.firstName || value.firstName === (split(value.fullNames)[0] ?? '').split(/\s+/)[0])) {
                next.firstName = (split(v)[0] ?? '').split(/\s+/)[0] ?? '';
              }
              onChange(next);
            }} />
          {f.help && <div className="dd-subtlest" style={{ marginTop: 4 }}>{f.help}</div>}
        </label>
      ))}
    </div>
  );
}
