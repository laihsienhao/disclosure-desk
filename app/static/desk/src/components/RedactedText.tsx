import { Fragment, type KeyboardEvent } from 'react';
import type { Span, SpanType } from '../lib/types';

export const LABEL_THIRD_PARTY = '█████ [third party]';
export const LABEL_CONTACT = '█████ [contact details]';
const BAR = '█████';
const CONTACT: SpanType[] = ['tp_email', 'tp_phone', 'tp_id'];
export const labelFor = (t: SpanType) => (CONTACT.includes(t) ? LABEL_CONTACT : LABEL_THIRD_PARTY);

type Kind = 'plain' | 'subject' | 'ambiguous' | 'third-party' | 'redacted';
interface Segment { kind: Kind; start: number; end: number; type?: SpanType }

/**
 * Splits the text into runs. Redacted ranges win over everything (one bar per redact span); outside
 * them, detected spans are marked by kind. Offsets index into `text`.
 */
export function segments(text: string, spans: Span[], redact: Span[]): Segment[] {
  const n = text.length;
  const red = new Int32Array(n).fill(-1);
  const det = new Int32Array(n).fill(-1);
  const rs = [...redact].sort((a, b) => a.start - b.start);
  rs.forEach((s, i) => { for (let p = Math.max(0, s.start); p < Math.min(n, s.end); p++) if (red[p] === -1) red[p] = i; });
  spans.forEach((s, i) => { for (let p = Math.max(0, s.start); p < Math.min(n, s.end); p++) if (det[p] === -1) det[p] = i; });
  const kindOf = (i: number): Kind => {
    const t = spans[i]!.type;
    return t === 'subject' ? 'subject' : t === 'subject_ambiguous' ? 'ambiguous' : 'third-party';
  };
  const out: Segment[] = [];
  let p = 0;
  while (p < n) {
    const r = red[p]!;
    if (r >= 0) {
      const s = rs[r]!;
      const end = Math.min(n, s.end);
      out.push({ kind: 'redacted', start: p, end, type: s.type });
      p = end;
      continue;
    }
    const d = det[p]!;
    let q = p + 1;
    while (q < n && red[q] === -1 && det[q] === d) q++;
    if (d >= 0) out.push({ kind: kindOf(d), start: spans[d]!.start < p ? p : spans[d]!.start, end: q, type: spans[d]!.type });
    else out.push({ kind: 'plain', start: p, end: q });
    p = q;
  }
  return out;
}

export interface Selection { start: number; end: number }
interface Props {
  text: string;
  spans: Span[];
  redact: Span[];
  /** Click (or Enter) on a redacted bar or a marked span. Gives the range the reviewer picked. */
  onSelect?: (sel: Selection) => void;
  selected?: Selection;
}

/**
 * The reader pane's text: subject highlighted, other people's data blacked out. A redacted run never
 * puts the original characters in the DOM (its accessible name is the pack label).
 */
export function RedactedText({ text, spans, redact, onSelect, selected }: Props) {
  const segs = segments(text, spans, redact);
  const interactive = (s: Segment) => {
    if (!onSelect || s.kind === 'plain') return {};
    // Marked (non-redacted) runs report their whole detected span, so overrides address it exactly.
    const range = s.kind === 'redacted' ? (redact.find((r) => r.start <= s.start && r.end >= s.end) ?? s)
      : (spans.find((x) => x.start <= s.start && x.end >= s.end) ?? s);
    const pick = () => onSelect({ start: range.start, end: range.end });
    return {
      role: 'button', tabIndex: 0, onClick: pick,
      onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } },
      'data-selected': selected && selected.start === range.start && selected.end === range.end ? 'true' : undefined,
    };
  };
  return (
    <div className="dd-reader">
      {segs.map((s) => {
        const key = `${s.start}-${s.end}`;
        const chunk = text.slice(s.start, s.end);
        switch (s.kind) {
          case 'redacted':
            return <span key={key} className="dd-bar" data-kind="redacted" aria-label={labelFor(s.type ?? 'tp_name')} title={labelFor(s.type ?? 'tp_name')} {...interactive(s)}>{BAR}</span>;
          // Each marked run is preceded by a visually hidden label, so its meaning is not carried by colour alone.
          case 'subject':
            return <Fragment key={key}><span className="dd-sr">The requester: </span><mark className="dd-subject" data-kind="subject" {...interactive(s)}>{chunk}</mark></Fragment>;
          case 'ambiguous':
            return <Fragment key={key}><span className="dd-sr">First name only, may be the requester: </span><mark className="dd-ambiguous" data-kind="ambiguous" title="First name only: may or may not be the requester" {...interactive(s)}>{chunk}</mark></Fragment>;
          case 'third-party':
            return <Fragment key={key}><span className="dd-sr">Another person's details, shown: </span><span className="dd-tp" data-kind="third-party" title="Another person's details, shown" {...interactive(s)}>{chunk}</span></Fragment>;
          default:
            return <Fragment key={key}>{chunk}</Fragment>;
        }
      })}
    </div>
  );
}
