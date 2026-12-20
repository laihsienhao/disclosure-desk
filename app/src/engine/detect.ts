import type { DetectOptions, FlatText, Span, SpanType, SubjectProfile } from './types';

/** Lower number wins an overlap. */
const PRIORITY: Record<SpanType, number> = {
  subject: 0,
  subject_ambiguous: 1,
  tp_mention: 2,
  tp_email: 3,
  tp_phone: 4,
  tp_id: 5,
  tp_name: 6,
};

const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;
const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Word-bounded, case-insensitive matches of a literal name. Whitespace inside matches any whitespace run. */
function findName(text: string, name: string): Array<[number, number]> {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return [];
  const body = parts.map(escapeRe).join('\\s+');
  // Boundaries are "not a letter/digit/underscore", so "Jordan's" and "Jordan." still match "Jordan".
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, 'giu');
  const out: Array<[number, number]> = [];
  for (const m of text.matchAll(re)) out.push([m.index, m.index + m[0].length]);
  return out;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;

const PHONE_RES: RegExp[] = [
  // UK mobile: 07700 900123, +44 7700 900123
  /(?<![\w+])(?:\+44\s?7\d{3}|07\d{3})[\s-]?\d{3}[\s-]?\d{3}(?!\d)/g,
  // UK geographic: 020 7946 0958, 01632 960 123
  /(?<![\w+])0\d{2,4}[\s-]?\d{3,4}[\s-]?\d{3,4}(?!\d)/g,
  // US / NANP: 555-0142, (555) 555-0142, +1 555 555 0142, 555.555.0142
  /(?<![\w+])(?:\+1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])?\d{3}[\s.-]\d{4}(?!\d)/g,
];
// International: "+" country code (1-3 digits), then groups separated by space, "." or "-".
const INTL_RE = /(?<![\w+])\+\d{1,3}(?:[\s.-]?\d{1,5}){1,6}(?!\d)/g;

/** International matches: keep 7-15 digits in total (E.164) and cut back to a whole digit group. */
function intlPhones(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of text.matchAll(INTL_RE)) {
    let str = m[0];
    // An ISO date glued on after a number is not part of it.
    const date = str.search(/[\s.-]\d{4}-(?:0[1-9]|1[0-2])(?:-\d{2})?$/);
    if (date > 0) str = str.slice(0, date);
    while (str.replace(/\D/g, '').length > 15) {
      const cut = Math.max(str.lastIndexOf(' '), str.lastIndexOf('.'), str.lastIndexOf('-'));
      if (cut <= 0) break;
      str = str.slice(0, cut);
    }
    const digits = str.replace(/\D/g, '').length;
    if (digits >= 7 && digits <= 15) out.push([m.index, m.index + str.length]);
  }
  return out;
}

/**
 * Every match of a global regex, retrying from the position after each match start (not after its end),
 * so a match that consumed the start of a later phone does not hide it. Cost stays linear in practice:
 * each retry re-scans at most one match length.
 */
function overlappingMatches(text: string, re: RegExp): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push([m.index, m.index + m[0].length]);
    re.lastIndex = m.index + 1;
  }
  return out;
}

/** Atomic tokens (mentions with an accountId, emails, phones, ids) are never cut or trimmed. */
interface Cand extends Span { atomic: boolean }

/**
 * A mention is the subject's by accountId. Only when the case has NO accountId AND the explicit
 * matchMentionsByName flag (set by the sample loader alone; the sample's fixture id does not exist on a real site) is the mention's display name compared with the subject's names.
 */
export function isSubjectMention(m: { accountId?: string; start: number; end: number }, text: string, subject: SubjectProfile, subjectNames: string[]): boolean {
  if (subject.accountId?.trim()) return m.accountId === subject.accountId;
  if (subject.matchMentionsByName !== true) return false;
  const shown = norm(text.slice(m.start, m.end).replace(/^@/, ''));
  return shown !== '' && subjectNames.some((n) => norm(n) === shown);
}

function collect(flat: FlatText, subject: SubjectProfile, opts: DetectOptions): Cand[] {
  const { text } = flat;
  const c: Cand[] = [];
  const add = (start: number, end: number, type: SpanType, atomic = false) => {
    if (end > start) c.push({ start, end, type, atomic });
  };

  // Names, aliases -> subject
  const subjectNames = [...subject.fullNames, ...subject.aliases].filter((n) => n.trim());
  for (const n of subjectNames) for (const [s, e] of findName(text, n)) add(s, e, 'subject');

  // First name alone -> ambiguous (overlap resolution removes it where a subject match covers it)
  if (subject.firstName?.trim()) for (const [s, e] of findName(text, subject.firstName)) add(s, e, 'subject_ambiguous');

  // Mentions. An empty accountId carries no identity: ignore it entirely.
  for (const m of flat.mentions) {
    if (!m.accountId) continue;
    add(m.start, m.end, isSubjectMention(m, flat.text, subject, subjectNames) ? 'subject' : 'tp_mention', true);
  }

  // Known people -> tp_name, minus the subject's own names. A known name made only of tokens of the subject's
  // full names or aliases ("Rivers", "Rivers Jordan") is the subject's, never a third party's.
  const own = new Set([...subjectNames, subject.firstName ?? ''].map(norm).filter(Boolean));
  const ownTokens = new Set([...own].flatMap((n) => n.split(' ')));
  const isOwn = (p: string) => own.has(norm(p)) || norm(p).split(' ').every((t) => ownTokens.has(t));
  const people = opts.knownPeople.filter((p) => p.trim() && !isOwn(p));
  for (const p of people) for (const [s, e] of findName(text, p)) add(s, e, 'tp_name');

  // The first name of a multi-word known person (capitalised in the text), unless it is one of the subject's own
  // name tokens. Fail safe: a first name shared by several known people is still a third party's name, so adding
  // a person never un-redacts a first name.
  for (const p of people) {
    const parts = norm(p).split(' ');
    const first = parts[0]!;
    if (parts.length < 2 || ownTokens.has(first)) continue;
    // A first name alone must start with a capital, so "a grace period" and "we will ship" are not names.
    for (const [s, e] of findName(text, first)) {
      const c = text[s]!;
      if (c !== c.toLowerCase()) add(s, e, 'tp_name');
    }
  }

  // Emails
  const subjectEmails = new Set(subject.emails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  for (const m of text.matchAll(EMAIL_RE)) {
    add(m.index, m.index + m[0].length, subjectEmails.has(m[0].toLowerCase()) ? 'subject' : 'tp_email', true);
  }

  // Phones
  for (const re of PHONE_RES) for (const [s, e] of overlappingMatches(text, re)) add(s, e, 'tp_phone', true);
  for (const [s, e] of intlPhones(text)) add(s, e, 'tp_phone', true);

  // IDs: configured patterns, then the subject's literal IDs
  const subjectIds = new Set(subject.ids.map((i) => i.trim().toLowerCase()).filter(Boolean));
  for (const src of opts.idPatterns) {
    let re: RegExp;
    try {
      re = new RegExp(`(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])`, 'gi');
    } catch (err) {
      throw new Error(`Invalid ID pattern "${src}": ${(err as Error).message}`);
    }
    for (const m of text.matchAll(re)) {
      add(m.index, m.index + m[0].length, subjectIds.has(m[0].toLowerCase()) ? 'subject' : 'tp_id', true);
    }
  }
  for (const id of subject.ids) for (const [s, e] of findName(text, id)) add(s, e, 'subject', true);

  return c;
}

/** Remove the parts of [start,end) covered by `taken` (sorted, non-overlapping). */
function subtract(start: number, end: number, taken: Span[]): Array<[number, number]> {
  let pieces: Array<[number, number]> = [[start, end]];
  for (const t of taken) {
    if (t.end <= start || t.start >= end) continue;
    const next: Array<[number, number]> = [];
    for (const [s, e] of pieces) {
      if (t.end <= s || t.start >= e) next.push([s, e]);
      else {
        if (t.start > s) next.push([s, t.start]);
        if (t.end < e) next.push([t.end, e]);
      }
    }
    pieces = next;
  }
  return pieces;
}

/**
 * Phone candidates that overlap or touch are merged into one `tp_phone` covering their union, so
 * two patterns reading the same digits differently (US `555-0142` and UK `0142 123456` in
 * `555-0142 123456`) never leave part of the number visible. Other candidates pass through unchanged.
 */
function mergePhones(cands: Cand[]): Cand[] {
  const phones = cands.filter((c) => c.type === 'tp_phone').sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Cand[] = [];
  for (const p of phones) {
    const last = merged[merged.length - 1];
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else merged.push({ ...p });
  }
  return [...cands.filter((c) => c.type !== 'tp_phone'), ...merged];
}

/**
 * Detect subject and third-party spans. Result is sorted and non-overlapping.
 *
 * Atomic tokens (mentions with an accountId, emails, phones, ids) are classified by what they are, in
 * full: a mention by its accountId, an email or id as `subject` only on an exact match with the subject's,
 * and no name, alias or first-name match may take any part of one (a name candidate overlapping an atomic
 * token is dropped). Phone candidates that overlap or touch are first merged into one. Atomic tokens that
 * still overlap each other resolve by priority, then length; the loser is dropped whole, except a phone, which
 * keeps its uncovered remainder(s) so no phone digit is left visible.
 *
 * Name candidates (subject names, first-name-only, known people) resolve by priority
 * subject > subject_ambiguous > tp_name. A lower-priority name only partly covered keeps its uncovered
 * remainder, so a third party's leftover words stay redacted and nothing cuts through a subject span.
 */
export function detectSpans(flat: FlatText, subject: SubjectProfile, opts: DetectOptions): Span[] {
  const byPriority = (a: Cand, b: Cand) =>
    PRIORITY[a.type] - PRIORITY[b.type] || b.end - b.start - (a.end - a.start) || a.start - b.start;
  const all = mergePhones(collect(flat, subject, opts));
  const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

  const atomics: Span[] = [];
  for (const cand of all.filter((c) => c.atomic).sort(byPriority)) {
    if (cand.type === 'tp_phone') {
      // A phone that loses to a higher-priority atomic span keeps its uncovered remainder(s), so no digit leaks.
      const taken = atomics.filter((a) => overlaps(a, cand)).sort((a, b) => a.start - b.start);
      for (let [s, e] of subtract(cand.start, cand.end, taken)) {
        while (s < e && /[\s.-]/.test(flat.text[s]!)) s++;
        while (e > s && /[\s.-]/.test(flat.text[e - 1]!)) e--;
        if (e > s && /\d/.test(flat.text.slice(s, e))) atomics.push({ start: s, end: e, type: 'tp_phone' });
      }
    } else if (!atomics.some((a) => overlaps(a, cand))) atomics.push({ start: cand.start, end: cand.end, type: cand.type });
  }

  const accepted: Span[] = [...atomics];
  for (const cand of all.filter((c) => !c.atomic).sort(byPriority)) {
    if (atomics.some((a) => overlaps(a, cand))) continue;
    for (let [s, e] of subtract(cand.start, cand.end, accepted)) {
      // Trim whitespace at the edges of a remainder; drop remainders with no letters or digits (e.g. a lone "@").
      while (s < e && /\s/.test(flat.text[s]!)) s++;
      while (e > s && /\s/.test(flat.text[e - 1]!)) e--;
      if (e <= s || !HAS_WORD_CHAR.test(flat.text.slice(s, e))) continue;
      accepted.push({ start: s, end: e, type: cand.type });
    }
    accepted.sort((a, b) => a.start - b.start);
  }
  return accepted.sort((a, b) => a.start - b.start);
}

const HINTS: Array<[string, RegExp]> = [
  ['health', /\b(health|medical|medication|illness|sick|sickness|diagnos\w*|disabilit\w*|disabled|allerg\w+|surgery|pregnan\w+|maternity|therapy|therapist|depress\w+|anxiety|cancer|diabet\w+|injur\w+|hospital|doctor|gp appointment|mental health|chronic|asthma)\b/i],
  ['diet', /\b(diet|dietary|vegetarian|vegan|halal|kosher|gluten|lactose|allerg\w+|nut[- ]free|pescatarian)\b/i],
  ['religion', /\b(religio\w+|church|mosque|synagogue|temple|prayer|pray|ramadan|eid|diwali|sabbath|christian|muslim|jewish|hindu|sikh|buddhist)\b/i],
  ['trade union', /\b(trade[- ]unions?|union (?:member|rep|representative|steward|meeting)\w*|unionis\w+|shop steward)\b/i],
  ['ethnicity', /\b(ethnic\w*|racial)\b/i],
  ['sexual orientation', /\b(sexual orientation|gay|lesbian|bisexual|transgender)\b/i],
  ['political', /\b(political (?:opinion|view|party|affiliation)s?|party member)\b/i],
];

/** Keyword hints for possible special-category data. Advisory only; never triggers redaction. */
export function specialCategoryHints(text: string): string[] {
  return HINTS.filter(([, re]) => re.test(text)).map(([k]) => k);
}
