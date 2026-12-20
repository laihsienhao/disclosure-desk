import type { ItemSummary, ItemViewResult, Proposal } from './types';

export type Command = 'next' | 'prev' | 'disclose' | 'withhold' | 'notThisPerson' | 'undo' | 'accept' | 'reject';
const KEYS: Record<string, Command> = { j: 'next', k: 'prev', d: 'disclose', w: 'withhold', n: 'notThisPerson', u: 'undo', a: 'accept', r: 'reject' };
/** The reason recorded when a reviewer says an item is not about the subject. */
export const NOT_ABOUT_REASON = 'not about subject';

interface KeyTarget { tagName?: string; type?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null }
export interface KeyInput { key: string; target: KeyTarget | null; ctrlKey: boolean; metaKey: boolean; altKey: boolean }

/** True when typing should go to the focused control, not to the review shortcuts. */
export function isTypingTarget(t: KeyTarget | null): boolean {
  if (!t) return false;
  const tag = (t.tagName ?? '').toUpperCase();
  // Checkboxes and radios (e.g. Atlaskit Toggle) take no typing, so shortcuts still work on them.
  if (tag === 'INPUT') return !['checkbox', 'radio'].includes((t.type ?? '').toLowerCase());
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (t.isContentEditable) return true;
  const role = t.getAttribute?.('role');
  return role === 'combobox' || role === 'textbox' || role === 'listbox' || role === 'option';
}

/** Spec 5.6 shortcuts. Ignored with modifier keys and while focus is in an input. */
export function keyCommand(e: KeyInput): Command | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey) return undefined;
  if (isTypingTarget(e.target)) return undefined;
  return KEYS[e.key.toLowerCase()];
}

export function moveSelection(ids: string[], current: string | undefined, dir: 1 | -1): string | undefined {
  if (!ids.length) return undefined;
  const i = current === undefined ? -1 : ids.indexOf(current);
  if (i < 0) return ids[0];
  return ids[Math.max(0, Math.min(ids.length - 1, i + dir))];
}

/**
 * Why Disclose is not allowed yet, from the item's view flags and its list summary.
 * The server re-checks all of these; this is so the reviewer sees the reasons before pressing d.
 */
export function discloseBlockers(s: ItemSummary | undefined, v: ItemViewResult | undefined): { blockers: string[]; needsConfirm: boolean } {
  const blockers: string[] = [];
  if (!v) return { blockers: ['Still loading.'], needsConfirm: false };
  if ('notVisible' in v) return { blockers: ["You cannot open this page in Confluence, so you cannot disclose it."], needsConfirm: false };
  const unresolved = v.unresolved ?? s?.unresolved;
  if (unresolved) blockers.push(`Unresolved: ${unresolved}. Withhold it, or run the search again.`);
  if (v.textSource === 'none') blockers.push(`The text could not be loaded${v.textError ? ` (${v.textError})` : ''}.`);
  if (v.peopleIncomplete) blockers.push("The list of other people in this case is incomplete. Run the search again to complete it.");
  if (v.staleOverrides.length) blockers.push(`${v.staleOverrides.length} manual ${v.staleOverrides.length === 1 ? 'redaction no longer matches' : 'redactions no longer match'} the text. Clear ${v.staleOverrides.length === 1 ? 'it' : 'them'} below.`);
  const ambiguous = !!s?.ambiguous || v.spans.some((x) => x.type === 'subject_ambiguous');
  const confirmed = v.item.ambiguousConfirmed || !!s?.ambiguousConfirmed;
  const needsConfirm = ambiguous && !confirmed;
  if (needsConfirm) blockers.push('Ambiguous: resolve it on Check first.');
  return { blockers, needsConfirm };
}

/** An ambiguous item still needing a decision: not confirmed and not withheld (a not-subject accept withholds without confirming). */
export const isOpenAmbiguity = (i: ItemSummary) => i.ambiguous && !i.ambiguousConfirmed && i.decision !== 'withhold';

export type Filter = 'all' | 'unreviewed' | 'ambiguous' | 'proposals' | 'withheld' | 'disclosed';
export function filterItems(items: ItemSummary[], f: Filter, proposals: Proposal[]): ItemSummary[] {
  const withProposal = new Set(proposals.filter((p) => p.status === 'pending' && p.itemId).map((p) => p.itemId));
  switch (f) {
    case 'unreviewed': return items.filter((i) => i.decision === 'unreviewed');
    case 'ambiguous': return items.filter(isOpenAmbiguity);
    case 'proposals': return items.filter((i) => withProposal.has(i.contentId));
    case 'withheld': return items.filter((i) => i.decision === 'withhold');
    case 'disclosed': return items.filter((i) => i.decision === 'disclose');
    default: return items;
  }
}

/** The withhold reason string decide() accepts: a listed reason, or `other:<text>` / `member-state exemption:<text>`. */
/**
 * The line under a withheld decision: the stored reason as a label ("other:waiting on HR" reads
 * "Other: waiting on HR"), plus what the requester is told when that differs.
 */
export function withheldNote(reason: string | undefined, forRequester?: string): string {
  if (reason === NOT_ABOUT_REASON) return 'Withheld: not about this person';
  if (!reason) return 'Withheld: no reason recorded';
  const m = /^(other|member-state exemption):(.*)$/s.exec(reason);
  const label = m ? `${m[1]}: ${m[2]!.trim()}` : reason;
  const note = `Withheld: ${label[0]!.toUpperCase()}${label.slice(1)}`;
  if (m?.[1] !== 'other') return note;
  const told = forRequester?.trim();
  return `${note}. The requester sees: ${told ? `Other: ${told}` : 'Other'}`;
}

export function withholdValue(reason: string, detail: string): string | undefined {
  if (!reason) return undefined;
  if (reason === 'other' || reason === 'member-state exemption') {
    const d = detail.trim();
    return d ? `${reason}:${d}` : undefined;
  }
  return reason;
}

/** Same rule as the backend's isGoneEvent: trashed/deleted, or detected-on-load with gone set. */
export const isGone = (e: { kind: string; gone?: string }) => e.kind === 'trashed' || e.kind === 'deleted' || (e.kind === 'detected-on-load' && (e.gone === 'trashed' || e.gone === 'missing'));

/** The text around the first span of a type, as the reader would see it: spans and redactions shifted to the window and clamped, so a cut redaction still covers what is left of it. */
export function excerpt<S extends { start: number; end: number }>(text: string, spans: S[], redact: S[], around: { start: number; end: number }, radius = 90): { text: string; spans: S[]; redact: S[] } {
  const from = Math.max(0, around.start - radius);
  const to = Math.min(text.length, around.end + radius);
  const pre = from > 0 ? '...' : '';
  const shift = (list: S[]) => list.filter((x) => x.end > from && x.start < to).map((x) => ({ ...x, start: Math.max(x.start, from) - from + pre.length, end: Math.min(x.end, to) - from + pre.length }));
  return { text: pre + text.slice(from, to) + (to < text.length ? '...' : ''), spans: shift(spans), redact: shift(redact) };
}
