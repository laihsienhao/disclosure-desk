/**
 * Detection and redaction evaluation on fixtures/acme.
 * Run from app/:  npm run eval   (= tsx ../scripts/eval.ts)
 *
 * The answer key is hand-labelled from the page text. It is never derived from detector output.
 *
 * Third-party NAME detection depends on a known-people directory. The eval supplies the answer key's
 * list. In the app that directory is built from the authors, editors and @mentions of the found
 * content, plus names the case team adds on the Search tab; the sample case is seeded with this same
 * list (src/sample/fixtures.ts SAMPLE_COLLEAGUES). A colleague named only in plain text, who is not in
 * the directory, is not detected: the "empty directory" line below shows that floor.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flattenAdf } from '../app/src/engine/adf';
import { detectSpans, specialCategoryHints } from '../app/src/engine/detect';
import { redactionSet, renderRedacted } from '../app/src/engine/policy';
import type { AdfNode, DetectOptions, Span, SpanType, SubjectProfile } from '../app/src/engine/types';

const dir = fileURLToPath(new URL('../fixtures/acme/', import.meta.url));
const read = <T>(p: string): T => JSON.parse(readFileSync(dir + p, 'utf8')) as T;

interface KeyEntry { text: string; type: SpanType }
interface AnswerKey {
  knownPeople: string[];
  idPatterns: string[];
  decoyFiles: string[];
  aliasOnlyFiles: string[];
  expectedExemptions: Record<string, string>;
  exemptionEvidence: Record<string, string>;
  outOfScopeSubjectReferences: Array<{ file: string; text: string; reason: string }>;
  files: Record<string, KeyEntry[]>;
}

const key = read<AnswerKey>('answer-key.json');
const subject = read<SubjectProfile>('subject.json');
const comments = read<Array<{ pageFile: string; adf: AdfNode }>>('comments.json');
const opts: DetectOptions = { knownPeople: key.knownPeople, idPatterns: key.idPatterns };

const TYPES: SpanType[] = ['subject', 'subject_ambiguous', 'tp_mention', 'tp_name', 'tp_email', 'tp_phone', 'tp_id'];
const CONTACT: SpanType[] = ['tp_email', 'tp_phone', 'tp_id'];

interface Tally { tp: number; fp: number; fn: number }
const newTallies = (): Record<string, Tally> => Object.fromEntries(TYPES.map((t) => [t, { tp: 0, fp: 0, fn: 0 }]));
const detection = newTallies();
const missed: string[] = [];
const spurious: string[] = [];

// Redaction tally (type-blind): the redaction set against the key's third-party entries.
const redaction: Tally = { tp: 0, fp: 0, fn: 0 };
const redactionFp: string[] = [];
const redactionFn: string[] = [];
let contactLeaks = 0;
let subjectBlackedOut = 0;
const leakDetail: string[] = [];

/** Multiset compare of "type\ttext" strings. */
function compare(expected: string[], actual: string[]): { tp: string[]; fp: string[]; fn: string[] } {
  const pool = new Map<string, number>();
  for (const a of actual) pool.set(a, (pool.get(a) ?? 0) + 1);
  const tp: string[] = [], fn: string[] = [];
  for (const e of expected) {
    const n = pool.get(e) ?? 0;
    if (n > 0) { pool.set(e, n - 1); tp.push(e); } else fn.push(e);
  }
  const fp: string[] = [];
  for (const [k, n] of pool) for (let i = 0; i < n; i++) fp.push(k);
  return { tp, fp, fn };
}

const docs: Array<{ id: string; adf: AdfNode }> = [
  ...Object.keys(key.files).filter((k) => !k.startsWith('comment:')).map((k) => ({ id: k, adf: read<AdfNode>('pages/' + k) })),
  ...comments.map((c, i) => ({ id: `comment:${i}`, adf: c.adf })),
];

const decoyHits: Array<{ file: string; text: string; type: SpanType }> = [];
const controlSubjectSpans: string[] = [];
let page11Hints: string[] = [];

for (const { id, adf } of docs) {
  const expected = key.files[id];
  if (!expected) throw new Error(`answer key has no entry for ${id}`);
  const flat = flattenAdf(adf);
  const spans = detectSpans(flat, subject, opts);
  const slice = (s: Span) => flat.text.slice(s.start, s.end);

  // Per-type detection
  const ex = expected.map((e) => `${e.type}\t${e.text}`);
  const ac = spans.map((s) => `${s.type}\t${slice(s)}`);
  const { tp, fp, fn } = compare(ex, ac);
  const bump = (list: string[], field: keyof Tally, sink?: string[]) => {
    for (const item of list) {
      const [type, text] = item.split('\t') as [SpanType, string];
      detection[type]![field]++;
      sink?.push(`${id}: ${type} "${text}"`);
    }
  };
  bump(tp, 'tp');
  bump(fp, 'fp', spurious);
  bump(fn, 'fn', missed);

  // Redaction: what would be blacked out by default (staff names redacted) vs the key's third-party entries
  const red = redactionSet(spans, { discloseStaffNames: false }, []);
  const redEx = expected.filter((e) => e.type !== 'subject' && e.type !== 'subject_ambiguous').map((e) => e.text);
  const redAc = red.map((s) => slice(s));
  const r = compare(redEx, redAc);
  redaction.tp += r.tp.length; redaction.fp += r.fp.length; redaction.fn += r.fn.length;
  r.fp.forEach((t) => redactionFp.push(`${id}: "${t}"`));
  r.fn.forEach((t) => redactionFn.push(`${id}: "${t}"`));

  // End-to-end on the rendered text: no keyed contact detail may survive, and no subject text may vanish
  const rendered = renderRedacted(flat, red);
  for (const e of expected) {
    if (CONTACT.includes(e.type) && rendered.includes(e.text)) { contactLeaks++; leakDetail.push(`${id}: "${e.text}"`); }
    if ((e.type === 'subject' || e.type === 'subject_ambiguous') && !rendered.includes(e.text)) subjectBlackedOut++;
  }

  if (key.decoyFiles.includes(id)) {
    for (const s of spans) if (/jordan/i.test(slice(s))) decoyHits.push({ file: id, text: slice(s), type: s.type });
  }
  if (id === '14-office-move.adf.json') {
    for (const s of spans) if (s.type === 'subject' || s.type === 'subject_ambiguous') controlSubjectSpans.push(slice(s));
  }
  if (id === '11-team-offsite-logistics.adf.json') page11Hints = specialCategoryHints(flat.text);
}

// Fixture sanity: each exemption page carries the wording a reviewer (or Rovo) would act on
const exemptionOk = Object.keys(key.expectedExemptions).every((f) =>
  flattenAdf(read<AdfNode>('pages/' + f)).text.toLowerCase().includes(key.exemptionEvidence[f]!));

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((100 * n) / d).toFixed(1)}%`);
const recall = (t: Tally) => (t.tp + t.fn === 0 ? 1 : t.tp / (t.tp + t.fn));
const precision = (t: Tally) => (t.tp + t.fp === 0 ? 1 : t.tp / (t.tp + t.fp));
const row = (name: string, t: Tally) =>
  `${name.padEnd(18)} ${String(t.tp).padStart(4)} ${String(t.fp).padStart(4)} ${String(t.fn).padStart(4)}   ${pct(t.tp, t.tp + t.fp).padStart(7)}   ${pct(t.tp, t.tp + t.fn).padStart(7)}`;

console.log(`Disclosure Desk detection eval: ${docs.length} documents (14 pages, ${comments.length} comments)`);
console.log(`subject: ${subject.fullNames.join(', ')}; known people: ${key.knownPeople.length} (assumed directory, from the answer key; in the app: authors, editors, @mentions and names added to the case; the sample case is seeded with this list)\n`);
console.log('Detection by span type (exact text and type match)');
console.log(`${'type'.padEnd(18)} ${'TP'.padStart(4)} ${'FP'.padStart(4)} ${'FN'.padStart(4)}   ${'prec'.padStart(7)}   ${'recall'.padStart(7)}`);
for (const t of TYPES) console.log(row(t, detection[t]!));
console.log('\nRedaction (default policy, staff names redacted; type-blind)');
console.log(row('redaction set', redaction));
console.log(`contact details left visible in rendered text: ${contactLeaks}`);
console.log(`subject or ambiguous text blacked out in rendered text: ${subjectBlackedOut}`);

// Assertions
// Subject recall is over every doc except alias-only pages (which have no subject entries by construction).
const aliasOnly = new Set(key.aliasOnlyFiles);
let subjTp = 0, subjFn = 0;
for (const { id } of docs) {
  if (aliasOnly.has(id)) continue;
  const exp = (key.files[id] ?? []).filter((e) => e.type === 'subject').length;
  const missedHere = missed.filter((m) => m.startsWith(`${id}: subject "`)).length;
  subjFn += missedHere; subjTp += exp - missedHere;
}
const subjectRecall = subjTp + subjFn === 0 ? 1 : subjTp / (subjTp + subjFn);
// Surname-only references are reported, never silently dropped: they count against recall below but not against the gate.
const oos = key.outOfScopeSubjectReferences;
const oosCaught = oos.filter((o) => {
  const f = flattenAdf(read<AdfNode>('pages/' + o.file));
  return detectSpans(f, subject, opts).some((s) => s.type === 'subject' && f.text.slice(s.start, s.end) === o.text);
}).length;
const oosPresent = oos.every((o) => flattenAdf(read<AdfNode>('pages/' + o.file)).text.includes(o.text));
const checks: Array<[string, boolean, string]> = [
  ['subject recall = 100% (alias-only pages excluded)', subjectRecall === 1, `${pct(subjTp, subjTp + subjFn)} (${subjTp}/${subjTp + subjFn})`],
  ['tp_email recall >= 95%', recall(detection.tp_email!) >= 0.95, pct(detection.tp_email!.tp, detection.tp_email!.tp + detection.tp_email!.fn)],
  ['tp_phone recall >= 95%', recall(detection.tp_phone!) >= 0.95, pct(detection.tp_phone!.tp, detection.tp_phone!.tp + detection.tp_phone!.fn)],
  ['tp_id recall >= 95%', recall(detection.tp_id!) >= 0.95, pct(detection.tp_id!.tp, detection.tp_id!.tp + detection.tp_id!.fn)],
  ['decoys: every Jordan hit is subject_ambiguous (and there are hits)', decoyHits.length > 0 && decoyHits.every((h) => h.type === 'subject_ambiguous'), `${decoyHits.length} hits: ${decoyHits.map((h) => `"${h.text}" ${h.type}`).join('; ')}`],
  ['negative control (page 14) has no subject spans', controlSubjectSpans.length === 0, `${controlSubjectSpans.length} found`],
  ['no keyed contact detail survives redaction', contactLeaks === 0, `${contactLeaks} leaked`],
  ['fixture sanity: exemption hints present', exemptionOk, ''],
  ['fixture sanity: out-of-scope references present', oosPresent, ''],
];

console.log('\nInformation only');
console.log(`subject recall including out-of-scope surname-only references: ${pct(subjTp + oosCaught, subjTp + subjFn + oos.length)} (${subjTp + oosCaught}/${subjTp + subjFn + oos.length})`);
for (const o of oos) console.log(`out-of-scope (not gated): ${o.file} "${o.text}": ${o.reason}`);
console.log(`tp_name recall: ${pct(detection.tp_name!.tp, detection.tp_name!.tp + detection.tp_name!.fn)} (${detection.tp_name!.tp}/${detection.tp_name!.tp + detection.tp_name!.fn}); full names, and capitalised first names of known people`);
// The floor: the same documents with an EMPTY known-people directory (no authors, no mentions harvested, nothing added).
let bareTp = 0, bareTotal = 0;
for (const { id, adf } of docs) {
  const flat = flattenAdf(adf);
  const found = detectSpans(flat, subject, { knownPeople: [], idPatterns: key.idPatterns }).filter((s) => s.type === 'tp_name').map((s) => `tp_name\t${flat.text.slice(s.start, s.end)}`);
  const exp = (key.files[id] ?? []).filter((e) => e.type === 'tp_name').map((e) => `tp_name\t${e.text}`);
  bareTp += compare(exp, found).tp.length; bareTotal += exp.length;
}
console.log(`tp_name recall with an EMPTY known-people directory: ${pct(bareTp, bareTotal)} (${bareTp}/${bareTotal}); plain-text names need the directory`);
console.log(`tp_mention recall: ${pct(detection.tp_mention!.tp, detection.tp_mention!.tp + detection.tp_mention!.fn)}`);
console.log(`alias-only pages (found by Rovo, not by rules): ${key.aliasOnlyFiles.join(', ')}`);
console.log(`special-category hints on page 11: ${page11Hints.join(', ') || 'none'}`);
if (missed.length) console.log(`\nMissed (${missed.length}):\n  ${missed.join('\n  ')}`);
if (spurious.length) console.log(`\nSpurious (${spurious.length}):\n  ${spurious.join('\n  ')}`);
if (redactionFn.length) console.log(`\nNot redacted but should be (${redactionFn.length}):\n  ${redactionFn.join('\n  ')}`);
if (redactionFp.length) console.log(`\nRedacted but not keyed (${redactionFp.length}):\n  ${redactionFp.join('\n  ')}`);
if (leakDetail.length) console.log(`\nContact leaks:\n  ${leakDetail.join('\n  ')}`);

console.log('\nChecks');
for (const [name, ok, detail] of checks) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
const pass = checks.every(([, ok]) => ok);
console.log(`\n${pass ? 'PASS' : 'FAIL'}`);
process.exit(pass ? 0 : 1);
