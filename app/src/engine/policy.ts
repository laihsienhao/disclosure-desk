import type { FlatText, Span, SpanType } from './types';

export interface CasePolicy { discloseStaffNames: boolean }
export interface Override { start: number; end: number; action: 'redact' | 'reveal' }

const NEVER_REDACT: SpanType[] = ['subject', 'subject_ambiguous'];
const STAFF: SpanType[] = ['tp_name', 'tp_mention'];
const CONTACT: SpanType[] = ['tp_email', 'tp_phone', 'tp_id'];

export const LABEL_THIRD_PARTY = '█████ [third party]';
export const LABEL_CONTACT = '█████ [contact details]';

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end;

function normalise(spans: Span[]): Span[] {
  const sorted = spans.filter((s) => s.end > s.start).map((s) => ({ ...s })).sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      if (CONTACT.includes(s.type) && !CONTACT.includes(last.type)) last.type = s.type;
    } else out.push(s);
  }
  return out;
}

/** Which spans get blacked out. Unknown span types are redacted by default. */
export function redactionSet(spans: Span[], policy: CasePolicy, overrides: Override[]): Span[] {
  let set = spans.filter((s) => {
    if (NEVER_REDACT.includes(s.type)) return false;
    if (policy.discloseStaffNames && STAFF.includes(s.type)) return false;
    return true;
  }).map((s) => ({ ...s }));
  for (const o of overrides) {
    if (o.action === 'reveal') set = set.filter((s) => !overlaps(s, o));
    else set.push({ start: o.start, end: o.end, type: 'tp_name' });
  }
  return normalise(set);
}

/** Replace each redacted span by its label, using offsets only. Right to left keeps offsets valid. */
export function renderRedacted(flat: FlatText, redact: Span[]): string {
  let text = flat.text;
  for (const s of normalise(redact).reverse()) {
    text = text.slice(0, s.start) + (CONTACT.includes(s.type) ? LABEL_CONTACT : LABEL_THIRD_PARTY) + text.slice(s.end);
  }
  return text;
}
