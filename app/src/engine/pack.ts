import type { AdfNode } from './types';
import type { Case, HoldEvent, Item, SearchRun } from '../store/types';
import { ATTACHMENTS_NOTE } from './cql';

/**
 * The disclosure pack as ADF. Pure: no I/O, no redaction. One page in two parts:
 *  - "For the requester": cover letter, their data and the list of what was withheld with the
 *    reason. This is the part that gets exported and sent, so it carries no search queries, no
 *    space lists, no source links, no change history and no staff free text.
 *  - "Internal record (remove before sending)": how the search was done, what changed after the
 *    request, who decided what, and the disclaimer. It stays on the restricted page as the record.
 * Everything it is given is already redacted: `redactedText` comes from the review redaction path,
 * and every item `title` and withhold reason has been redacted by the caller (packService). It never
 * reads item content, spans or overrides, and writes no account ids or mentions (a mention would notify
 * people): deciders appear by display name in the internal record; editors and searchers are never named.
 */
export interface PackInput {
  case: Case;
  disclosed: { item: Item; redactedText: string; sourceUrl: string; pinnedWhen: string }[];
  withheld: { item: Item; sourceUrl: string }[];
  /** Decided "disclose", but the request-time version can no longer be read. */
  unavailable: { item: Item; reason: string; sourceUrl: string }[];
  /** The latest decision on each item: the display name of the case-team member who made it (plain text) and when. Internal record only. */
  decisions?: { contentId: string; byName: string; at: string }[];
  runs: SearchRun[];
  holds: HoldEvent[];
  coverLetter?: string;
  generatedAt: string;
}

/** What the requester reads for a disclosed item whose request-date version can no longer be read. */
export const REQUEST_DATE_UNAVAILABLE = 'Version from the request date unavailable: it no longer exists in the form it had on the date of the request.';

export const DISCLAIMER = 'This app does not give legal advice.';
/** GDPR / UK GDPR Art. 15(1)(a)-(h): the information that goes with the copy (used by the Rovo cover-letter task and the blank template). */
export const ART15_CHECKLIST = [
  '(a) the purposes of the processing',
  '(b) the categories of personal data concerned',
  '(c) the recipients or categories of recipient to whom the personal data have been or will be disclosed, in particular recipients in third countries or international organisations',
  '(d) where possible, the envisaged period for which the personal data will be stored, or, if not possible, the criteria used to determine that period',
  '(e) the existence of the right to request rectification or erasure of personal data, restriction of processing, or to object to such processing',
  '(f) the right to lodge a complaint with a supervisory authority',
  '(g) where the personal data are not collected from the data subject, any available information as to their source',
  '(h) the existence of automated decision-making, including profiling, and, at least in those cases, meaningful information about the logic involved, as well as the significance and the envisaged consequences of such processing for the data subject',
];

export const COVER_LETTER_TEMPLATE = [
  'Dear [name],',
  'Thank you for your subject access request. [Say what you searched, what is enclosed, what was withheld and why, and how the requester can ask questions or complain to the supervisory authority.]',
  'Information about the processing (Art. 15(1)):',
  ...ART15_CHECKLIST.map((line) => `[${line}: ...]`),
  'Yours sincerely,',
  '[name, role]',
].join('\n');

// ---------- ADF helpers ----------
type Mark = { type: string; attrs?: Record<string, unknown> };
type Inline = AdfNode & { marks?: Mark[] };
const text = (t: string, marks?: Mark[]): Inline[] => (t ? [{ type: 'text', text: t, ...(marks ? { marks } : {}) }] : []);
const link = (label: string, href: string): Inline[] => text(label, [{ type: 'link', attrs: { href } }]);
const strong = (t: string): Inline[] => text(t, [{ type: 'strong' }]);
const para = (...inline: Inline[][]): AdfNode => ({ type: 'paragraph', content: inline.flat() });
const heading = (level: number, t: string): AdfNode => ({ type: 'heading', attrs: { level }, content: text(t) });
const bullets = (items: AdfNode[][]): AdfNode => ({ type: 'bulletList', content: items.map((content) => ({ type: 'listItem', content })) });
/** Plain multi-line text -> one paragraph per non-empty line. */
const lines = (t: string): AdfNode[] => t.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).map((l) => para(text(l)));

const day = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 10);
};
const typeLabel = (i: Item) => (i.type === 'blogpost' ? 'blog post' : i.type);

/**
 * Personal spaces are keyed `~<accountId>` or `~<username>`: a third party's identifier. The pack
 * never shows one; lists show a count, and free strings (run note, CQL, out-of-scope) mask each
 * key. Storage keeps the raw keys for the case team. The CQL operator `text ~ "…"` is not a key.
 */
const PERSONAL_KEY = /~[A-Za-z0-9][^\s,;()"'\\]*/g;
export const maskPersonalSpaces = (s: string): string => s.replace(PERSONAL_KEY, '[personal space]');
export function spaceList(keys: string[]): string {
  const named = keys.filter((k) => !k.startsWith('~'));
  const n = keys.length - named.length;
  const parts = [...named, ...(n ? [`${n} personal space${n === 1 ? '' : 's'}`] : [])];
  return parts.length ? parts.join(', ') : 'none';
}

/** "other:<text>" and "member-state exemption:<text>" read as "Other: <text>" / "Member-state exemption: <text>". */
export function reasonLabel(r: string | undefined): string {
  if (!r) return 'no reason recorded';
  if (r === 'not about subject') return 'Not about you';
  const m = /^(other|member-state exemption):(.*)$/s.exec(r);
  if (!m) return r;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)}: ${m[2]!.trim()}`;
}

/** The reason as the requester sees it: for "other:", the separate requester-facing reason (else just "Other"); the staff text after "other:" stays in the internal record. */
export function requesterReason(r: string | undefined, forRequester?: string): string {
  if (r && /^other:/s.test(r)) return forRequester?.trim() ? `Other: ${forRequester.trim()}` : 'Other';
  return reasonLabel(r);
}

/** All text in a node, block children joined by newlines (used by tests and the service). */
export function adfText(n: AdfNode): string {
  const href = ((n as Inline).marks ?? []).find((m) => m.type === 'link')?.attrs?.href;
  if (n.type === 'text') return typeof href === 'string' ? `${n.text ?? ''} <${href}>` : n.text ?? '';
  const parts = (n.content ?? []).map(adfText);
  const inline = n.type === 'paragraph' || n.type === 'heading';
  return parts.join(inline ? '' : '\n');
}

// ---------- sections ----------
function coverLetter(input: PackInput): AdfNode[] {
  const t = input.coverLetter?.trim();
  return lines(t ? t : COVER_LETTER_TEMPLATE);
}

function disclosed(input: PackInput): AdfNode[] {
  const out: AdfNode[] = [];
  const total = input.disclosed.length + input.unavailable.length;
  if (!total) return [para(text('No pages or comments are disclosed in this pack.'))];
  out.push(para(text(`${total} ${total === 1 ? 'page or comment' : 'pages and comments'}. Each is shown as it was on the date of the request${input.disclosed.some((d) => d.item.createdAfterRequest) ? ', or, if it was created later, as the search found it' : ''}. Details of other people are replaced by "█████ [third party]" or "█████ [contact details]".`)));
  const rows = [
    ...input.disclosed.map((d) => ({ key: d.item.title.toLowerCase(), d, u: undefined })),
    ...input.unavailable.map((u) => ({ key: u.item.title.toLowerCase(), d: undefined, u })),
  ].sort((a, b) => a.key.localeCompare(b.key));
  for (const r of rows) {
    if (r.d) {
      const { item, redactedText, pinnedWhen } = r.d;
      out.push(heading(3, item.title || '(untitled)'));
      // A page created after the request has no request-date version: say which version is shown instead.
      const version = item.createdAfterRequest
        ? `created after the request; version found by the search: v${item.pinnedVersion} (${pinnedWhen})`
        : `version on the request date: v${item.pinnedVersion} (${pinnedWhen})`;
      out.push(para(text(`${typeLabel(item)} · ${version}`)));
      const body = lines(redactedText);
      out.push(...(body.length ? body : [para(text('(no text)'))]));
    } else if (r.u) {
      const { item } = r.u;
      out.push(heading(3, item.title || '(untitled)'));
      out.push(para(text(typeLabel(item))));
      // The technical reason (which may mention who could read what) stays in the internal record.
      out.push(para(strong(REQUEST_DATE_UNAVAILABLE)));
    }
  }
  return out;
}

type Cell = { type: 'tableHeader' | 'tableCell'; content: AdfNode[] };
const cell = (type: Cell['type'], content: Inline[]): Cell => ({ type, content: [para(content)] });
const table = (head: string[], rows: Inline[][][]): AdfNode => ({
  type: 'table',
  attrs: { isNumberColumnEnabled: false, layout: 'default' },
  content: [
    { type: 'tableRow', content: head.map((h) => cell('tableHeader', text(h))) },
    ...rows.map((r) => ({ type: 'tableRow', content: r.map((c) => cell('tableCell', c)) })),
  ],
} as AdfNode);

function withheld(input: PackInput): AdfNode[] {
  // Items withheld as "not about subject" are outside the request, so the requester's copy leaves them out.
  // The rest are summarised by reason with no titles: a title can give away what was withheld. The internal record keeps the full list.
  const shown = input.withheld.filter((w) => w.item.withholdReason !== 'not about subject');
  if (!shown.length) return [para(text('Nothing has been withheld.'))];
  const counts = new Map<string, number>();
  for (const w of shown) {
    const label = maskPersonalSpaces(requesterReason(w.item.withholdReason, w.item.requesterReason));
    const key = label ? `${label[0]!.toUpperCase()}${label.slice(1)}` : label;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([reason, n]) => [text(reason), text(String(n))]);
  return [
    para(text(`We withheld ${shown.length} ${shown.length === 1 ? 'item' : 'items'} from this response, for the reasons below.`)),
    table(['Reason', 'Items'], rows),
  ];
}

/** Internal record: every item with its decision, the full reason, who decided and when, and a link to the source. */
function decisions(input: PackInput): AdfNode[] {
  const by = new Map((input.decisions ?? []).map((d) => [d.contentId, d]));
  const all = [
    ...input.disclosed.map((d) => ({ item: d.item, sourceUrl: d.sourceUrl, decision: 'Disclose' })),
    ...input.unavailable.map((u) => ({ item: u.item, sourceUrl: u.sourceUrl, decision: `Disclose (request-date version unavailable: ${u.reason})` })),
    ...input.withheld.map((w) => ({ item: w.item, sourceUrl: w.sourceUrl, decision: 'Withhold' })),
  ].sort((a, b) => a.item.title.localeCompare(b.item.title) || a.item.contentId.localeCompare(b.item.contentId));
  if (!all.length) return [para(text('No decisions were made.'))];
  const rows = all.map((r) => {
    const d = by.get(r.item.contentId);
    return [
      text(`${r.item.title || '(untitled)'} (${typeLabel(r.item)})`),
      text(r.decision),
      text(r.item.decision === 'withhold' ? maskPersonalSpaces(`${reasonLabel(r.item.withholdReason)}${r.item.requesterReason ? ` (the requester sees: ${r.item.requesterReason})` : ''}`) : '-'),
      d ? text(`${d.byName} on ${day(d.at)}`) : text('not recorded'),
      link('source', r.sourceUrl),
    ];
  });
  return [table(['Page or comment', 'Decision', 'Reason', 'Decided by', 'Source'], rows)];
}

function runNote(note: string | undefined): string {
  const n = (note ?? '').replace(ATTACHMENTS_NOTE, '').replace(/\s+/g, ' ').trim();
  return n ? ` ${maskPersonalSpaces(n)}` : '';
}

function searchLog(input: PackInput): AdfNode[] {
  // Stated once for the whole pack (runs logged before the note existed are covered too); removed from each run's note below.
  const attachments = para(strong('Attachments: '), text(ATTACHMENTS_NOTE));
  if (!input.runs.length) return [para(text('No searches were run.')), attachments];
  const out: AdfNode[] = [attachments];
  const runs = [...input.runs].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  runs.forEach((r, i) => {
    out.push(heading(3, `Search ${i + 1} on ${day(r.at)}`));
    out.push(para(text(`${r.queries.length} ${r.queries.length === 1 ? 'search' : 'searches'}, ${r.newItems} new ${r.newItems === 1 ? 'result' : 'results'}.${runNote(r.note)}`)));
    if (r.queries.length) out.push(bullets(r.queries.map((q) => [para(text(`${maskPersonalSpaces(q.cql)}: ${q.hits} ${q.hits === 1 ? 'result' : 'results'}${q.capped ? ' (more results exist than were reviewed)' : ''}`))])));
    const cov = r.coverage;
    const cover: AdfNode[][] = [
      [para(strong('Spaces searched: '), text(spaceList(cov.searchedSpaces)))],
      [para(strong('Spaces the searcher could not see: '), text(spaceList(cov.gapSpaces)))],
      [para(strong('Out of scope: '), text(cov.outOfScope.length ? cov.outOfScope.map((o) => maskPersonalSpaces(`${o.space.startsWith('~') ? '[personal space]' : o.space} (${o.reason})`)).join('; ') : 'none'))],
    ];
    out.push(bullets(cover));
  });
  return out;
}

/** Version events (edits) sort by toVersion; "gone" events (trashed, deleted, found missing) follow, by time. */
const isVersionEvent = (e: HoldEvent) => (e.kind === 'edited' || e.kind === 'detected-on-load') && !e.gone && e.toVersion !== undefined;

function holdLines(item: Item | undefined, events: HoldEvent[]): string[] {
  const versions = events.filter(isVersionEvent).sort((a, b) => a.toVersion! - b.toVersion! || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const gone = events.filter((e) => !isVersionEvent(e)).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const out: string[] = [];
  // The stored fromVersion is not trusted (events arrive out of order and overlap): "from" is the previous event's "to".
  let from = item?.pinnedVersion ?? versions[0]?.fromVersion ?? 0;
  for (const e of versions) {
    if (e.toVersion! <= from) continue; // a duplicate record of a version already listed
    const how = e.kind === 'edited' ? 'Edited' : 'Change found when the case was opened';
    out.push(`${how}: v${from} → v${e.toVersion} on ${day(e.at)}`);
    from = e.toVersion!;
  }
  for (const e of gone) {
    const how = e.kind === 'trashed' ? 'Trashed' : e.kind === 'deleted' ? 'Deleted' : e.gone === 'trashed' ? 'Found in the trash when the case was opened' : 'Found missing when the case was opened';
    out.push(`${how} on ${day(e.at)}`);
  }
  return out;
}

function holdEvents(input: PackInput): AdfNode[] {
  if (!input.holds.length) return [para(text('Nothing changed after the request.'))];
  const items = new Map<string, Item>();
  for (const x of [...input.disclosed, ...input.withheld, ...input.unavailable]) items.set(x.item.contentId, x.item);
  const byItem = new Map<string, HoldEvent[]>();
  for (const e of input.holds) byItem.set(e.contentId, [...(byItem.get(e.contentId) ?? []), e]);
  const out: AdfNode[] = [para(text('These pages changed after the request. The requester\'s copy above shows each one as it was on the date of the request.'))];
  const ids = [...byItem.keys()].sort((a, b) => (items.get(a)?.title ?? a).localeCompare(items.get(b)?.title ?? b));
  for (const id of ids) {
    const item = items.get(id);
    const ls = holdLines(item, byItem.get(id)!);
    if (!ls.length) continue;
    out.push(para(strong(item ? item.title || '(untitled)' : `Page ${id}`), text(item ? ` (request-date version v${item.pinnedVersion})` : '')));
    out.push(bullets(ls.map((l) => [para(text(l))])));
  }
  return out;
}

export const REQUESTER_HEADING = 'For the requester';
export const INTERNAL_HEADING = 'Internal record (remove before sending)';

const panel = (panelType: 'info' | 'warning', ...inline: Inline[][]): AdfNode => ({ type: 'panel', attrs: { panelType }, content: [para(...inline)] } as AdfNode);

export function buildPackAdf(input: PackInput): AdfNode {
  const c = input.case;
  const content: AdfNode[] = [
    para(text(`Case ${c.id} · ${c.regime} GDPR · request received ${c.receivedOn} · pack generated ${day(input.generatedAt)}`)),
    panel('info', text(`This page has two parts. Send only the first, "${REQUESTER_HEADING}". The second part is the case team's record and must be removed before you export or send anything.`)),
    heading(1, REQUESTER_HEADING),
    heading(2, 'Cover letter'), ...coverLetter(input),
    heading(2, 'Your data'), ...disclosed(input),
    heading(2, 'Information withheld'), ...withheld(input),
    { type: 'rule' } as AdfNode,
    heading(1, INTERNAL_HEADING),
    panel('warning', strong('Do not send this part. '), text('It records how the search was done, what changed after the request and who decided what. Keep it on this restricted page.')),
    heading(2, 'How we searched'), ...searchLog(input),
    heading(2, 'Changes since the request'), ...holdEvents(input),
    heading(2, 'Decisions'), ...decisions(input),
    heading(2, 'Disclaimer'), para(text(DISCLAIMER)),
  ];
  return { type: 'doc', version: 1, content } as AdfNode;
}
