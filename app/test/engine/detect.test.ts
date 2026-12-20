import { describe, it, expect } from 'vitest';
import { detectSpans, specialCategoryHints } from '../../src/engine/detect';
import type { FlatText, SubjectProfile, DetectOptions, Span } from '../../src/engine/types';

const subject: SubjectProfile = {
  accountId: 'acc-jordan',
  fullNames: ['Jordan Rivers'],
  aliases: ['JR'],
  emails: ['jordan.rivers@example.com'],
  ids: ['E-10442'],
  firstName: 'Jordan',
};
const opts: DetectOptions = { knownPeople: [], idPatterns: [] };
const flat = (text: string, mentions: FlatText['mentions'] = []): FlatText => ({ text, mentions });
const pieces = (text: string, spans: Span[]) => spans.map((s) => [text.slice(s.start, s.end), s.type]);
const run = (text: string, o: Partial<DetectOptions> = {}, s: SubjectProfile = subject, mentions: FlatText['mentions'] = []) =>
  pieces(text, detectSpans(flat(text, mentions), s, { ...opts, ...o }));

describe('subject matches', () => {
  it('finds full name, alias, email and id, case-insensitively', () => {
    const text = 'JORDAN RIVERS (jr) wrote from Jordan.Rivers@Example.com about e-10442.';
    expect(run(text)).toEqual([
      ['JORDAN RIVERS', 'subject'],
      ['jr', 'subject'],
      ['Jordan.Rivers@Example.com', 'subject'],
      ['e-10442', 'subject'],
    ]);
  });
  it('is word-bounded', () => {
    expect(run('The JRs and Jordanian staff')).toEqual([]);
  });
  it('handles possessives', () => {
    expect(run("Jordan Rivers's laptop; Jordan Rivers’ desk")).toEqual([
      ['Jordan Rivers', 'subject'],
      ['Jordan Rivers', 'subject'],
    ]);
  });
  it('tolerates newlines and double spaces inside a name', () => {
    expect(run('Jordan\n Rivers')).toEqual([['Jordan\n Rivers', 'subject']]);
  });
});

describe('mentions', () => {
  const text = 'Hi @Jordan Rivers and @Sam Patel and @Ghost.';
  const mentions = [
    { start: 3, end: 17, accountId: 'acc-jordan' },
    { start: 22, end: 32, accountId: 'acc-sam' },
    { start: 37, end: 43, accountId: '' },
  ];
  it('classes the subject accountId as subject and others as tp_mention', () => {
    expect(run(text, {}, subject, mentions)).toEqual([
      ['@Jordan Rivers', 'subject'],
      ['@Sam Patel', 'tp_mention'],
    ]);
  });
  it('ignores a mention with an empty accountId', () => {
    const t = 'Thanks @Unknown!';
    const out = run(t, {}, subject, [{ start: 7, end: 15, accountId: '' }]);
    expect(out).toEqual([]);
  });
  it('an empty-accountId mention is never subject, even when the profile has no accountId', () => {
    const t = 'Thanks @Unknown!';
    const noId: SubjectProfile = { ...subject, accountId: undefined };
    expect(run(t, {}, noId, [{ start: 7, end: 15, accountId: '' }])).toEqual([]);
  });
  it('subject as a site user: their mention is never tp_mention (and neither is a mention of them under a stale name)', () => {
    const t = 'cc @Jordan R.';
    const out = detectSpans(flat(t, [{ start: 3, end: 13, accountId: 'acc-jordan' }]), subject, opts);
    expect(out.map((s) => s.type)).toEqual(['subject']);
    expect(out.some((s) => s.type === 'tp_mention')).toBe(false);
  });
  it('subject display name in knownPeople is ignored', () => {
    const text2 = 'Jordan Rivers met Sam Patel';
    expect(run(text2, { knownPeople: ['Jordan Rivers', 'jr', 'Jordan', 'Sam Patel'] })).toEqual([
      ['Jordan Rivers', 'subject'],
      ['Sam Patel', 'tp_name'],
    ]);
  });
});

describe('first-name-only', () => {
  it('is subject_ambiguous', () => {
    expect(run('Jordan said hello')).toEqual([['Jordan', 'subject_ambiguous']]);
  });
  it('is not flagged inside a full-name or alias match', () => {
    expect(run('Jordan Rivers said hello')).toEqual([['Jordan Rivers', 'subject']]);
  });
  it('"Jordan Lee" flags Jordan only; Lee is untouched', () => {
    expect(run('Jordan Lee said hello')).toEqual([['Jordan', 'subject_ambiguous']]);
  });
  it('Lee is a tp_name only when in known people; the subject span is not cut', () => {
    expect(run('Jordan Lee said hello', { knownPeople: ['Lee'] })).toEqual([
      ['Jordan', 'subject_ambiguous'],
      ['Lee', 'tp_name'],
    ]);
  });
  it('a known person containing the first name: ambiguous wins the overlap, the remainder is still redacted', () => {
    expect(run('Jordan Lee said hello', { knownPeople: ['Jordan Lee'] })).toEqual([
      ['Jordan', 'subject_ambiguous'],
      ['Lee', 'tp_name'],
    ]);
  });
});

describe('third-party spans', () => {
  it('known people are tp_name', () => {
    expect(run('Ask sam patel about it', { knownPeople: ['Sam Patel'] })).toEqual([['sam patel', 'tp_name']]);
  });
  it('emails are tp_email unless the subject\'s', () => {
    const text = 'jordan.rivers@example.com cc sam.patel@example.com';
    expect(run(text)).toEqual([
      ['jordan.rivers@example.com', 'subject'],
      ['sam.patel@example.com', 'tp_email'],
    ]);
  });
  it('does not swallow trailing punctuation in emails', () => {
    expect(run('mail sam.patel@example.com.')).toEqual([['sam.patel@example.com', 'tp_email']]);
  });
  it.each([
    '07700 900123',
    '+44 7700 900123',
    '555-0142',
    '(555) 555-0142',
    '+1 555 555 0142',
  ])('phone %s is tp_phone', (phone) => {
    expect(run(`call ${phone} today`)).toEqual([[phone, 'tp_phone']]);
  });
  it('does not treat a UK phone as two phones or dates as phones', () => {
    expect(run('On 2026-12-14 call 07700 900123.')).toEqual([['07700 900123', 'tp_phone']]);
  });
  it('idPatterns give tp_id, and subject for the subject\'s own id', () => {
    expect(run('E-20931 and E-10442', { idPatterns: ['E-\\d{5}'] })).toEqual([
      ['E-20931', 'tp_id'],
      ['E-10442', 'subject'],
    ]);
  });
  it('an invalid idPattern throws rather than silently skipping', () => {
    expect(() => run('x', { idPatterns: ['('] })).toThrow();
  });
});

describe('emails, phones and ids are atomic tokens', () => {
  it('an alias inside a third-party email does not cut it', () => {
    expect(run('mail jr.smith@example.com now')).toEqual([['jr.smith@example.com', 'tp_email']]);
  });
  it('the first name inside a third-party email does not cut it', () => {
    expect(run('mail jordan.lee@example.com now')).toEqual([['jordan.lee@example.com', 'tp_email']]);
  });
  it("the subject's unlisted email is a whole tp_email, not split", () => {
    expect(run('mail jordan.rivers@gmail.com now')).toEqual([['jordan.rivers@gmail.com', 'tp_email']]);
  });
  it('an alias inside an id-pattern match does not cut it', () => {
    expect(run('ticket JR-20931 open', { idPatterns: ['[A-Z]{2}-\\d{5}'] })).toEqual([['JR-20931', 'tp_id']]);
  });
  it('the first name inside an id-pattern match does not cut it', () => {
    expect(run('ticket Jordan-20931 open', { idPatterns: ['[A-Za-z]+-\\d{5}'] })).toEqual([['Jordan-20931', 'tp_id']]);
  });
  it("the subject's own email and id stay subject, whole", () => {
    expect(run('jordan.rivers@example.com / E-10442', { idPatterns: ['E-\\d{5}'] })).toEqual([
      ['jordan.rivers@example.com', 'subject'],
      ['E-10442', 'subject'],
    ]);
  });
});

describe('a mention with an accountId is atomic', () => {
  it('a decoy mentioned by accountId is one tp_mention, not ambiguous plus a remainder', () => {
    const t = 'ping @Jordan Lee now';
    const out = pieces(t, detectSpans(flat(t, [{ start: 5, end: 16, accountId: 'acc-lee' }]), subject, opts));
    expect(out).toEqual([['@Jordan Lee', 'tp_mention']]);
  });
  it("another person's mention reading 'Jordan Rivers' is tp_mention, not subject", () => {
    const t = 'ping @Jordan Rivers now';
    const out = pieces(t, detectSpans(flat(t, [{ start: 5, end: 19, accountId: 'acc-other' }]), subject, opts));
    expect(out).toEqual([['@Jordan Rivers', 'tp_mention']]);
  });
  it("the subject's mention under a different display text is one whole subject span", () => {
    const t = 'ping @Sam Patel now';
    const out = pieces(t, detectSpans(flat(t, [{ start: 5, end: 15, accountId: 'acc-jordan' }]), subject, { ...opts, knownPeople: ['Sam Patel'] }));
    expect(out).toEqual([['@Sam Patel', 'subject']]);
  });
});

describe('phone formats', () => {
  it.each([
    '+44 20 7946 0958',
    '+65 9123 4567',
    '+33 1 23 45 67 89',
    '020 7946 0958',
  ])('%s is one whole tp_phone', (phone) => {
    expect(run(`call ${phone} today`)).toEqual([[phone, 'tp_phone']]);
  });
  it('never ends in the middle of a digit group', () => {
    // 09581 is not a valid continuation, so only the whole groups before it are matched.
    expect(run('ext 020 7946 09581 end')).toEqual([['020 7946', 'tp_phone']]);
  });
  it.each([
    ['call 555-0142 200 times', '555-0142'],
    ['call (555) 555-0142 123', '(555) 555-0142'],
    ['call 555-0142 2026-12-14', '555-0142'],
    ['call 555-0142 12345 units', '555-0142'],
    ['call 555-0142 90210', '555-0142'],
  ])('a phone followed by digits is still found, and only the phone: %s', (text, phone) => {
    expect(run(text)).toEqual([[phone, 'tp_phone']]);
  });
  it('does not swallow a following date into an international number', () => {
    expect(run('+65 9123 4567 2026-12-14')).toEqual([['+65 9123 4567', 'tp_phone']]);
  });
});

describe('overlapping or touching phone candidates merge into one span', () => {
  it('a US match and an overlapping UK geographic match give one tp_phone over the union', () => {
    expect(run('call 555-0142 123456')).toEqual([['555-0142 123456', 'tp_phone']]);
  });
  it('two phones separated by words stay two spans', () => {
    expect(run('555-0142 or 020 7946 0958')).toEqual([
      ['555-0142', 'tp_phone'],
      ['020 7946 0958', 'tp_phone'],
    ]);
  });
});

describe('no phone digit is left uncovered', () => {
  it('a merged phone that overlaps a third-party email keeps its uncovered remainder', () => {
    expect(run('x 555-0142 123456@foo.com')).toEqual([
      ['555-0142', 'tp_phone'],
      ['123456@foo.com', 'tp_email'],
    ]);
  });
  it('a phone after another phone is found even when a pattern consumed its start', () => {
    expect(run('call 555-0142 020 7946 0958')).toEqual([['555-0142 020 7946 0958', 'tp_phone']]);
  });
  it("a merged phone next to the subject's email leaves the subject span intact", () => {
    const s = { ...subject, emails: ['123456@example.com'] };
    expect(run('call 555-0142 123456@example.com', {}, s)).toEqual([
      ['555-0142', 'tp_phone'],
      ['123456@example.com', 'subject'],
    ]);
  });
  it("a merged phone next to the subject's id leaves the subject span intact", () => {
    const s = { ...subject, ids: ['123456'] };
    expect(run('call 555-0142 123456', {}, s)).toEqual([
      ['555-0142', 'tp_phone'],
      ['123456', 'subject'],
    ]);
  });
});

describe('overlaps', () => {
  it('subject email vs third-party email in one line', () => {
    const text = 'jordan.rivers@example.com cc sam.patel@example.com';
    const out = detectSpans(flat(text), subject, opts);
    expect(out.map((s) => s.type)).toEqual(['subject', 'tp_email']);
  });
  it('subject wins over an overlapping tp_name; output never overlaps and never cuts the subject span', () => {
    const text = 'Meeting with Jordan Rivers Patel today';
    const out = detectSpans(flat(text), subject, { ...opts, knownPeople: ['Rivers Patel'] });
    expect(pieces(text, out)).toEqual([
      ['Jordan Rivers', 'subject'],
      ['Patel', 'tp_name'],
    ]);
    for (let i = 1; i < out.length; i++) expect(out[i]!.start).toBeGreaterThanOrEqual(out[i - 1]!.end);
  });
  it('subject email inside a sentence with a colleague name', () => {
    const text = 'Sam Patel forwarded jordan.rivers@example.com';
    expect(run(text, { knownPeople: ['Sam Patel'] })).toEqual([
      ['Sam Patel', 'tp_name'],
      ['jordan.rivers@example.com', 'subject'],
    ]);
  });
  it('a subject alias inside a known name beats it without leaving overlaps', () => {
    const text = 'JR Smith spoke';
    const out = detectSpans(flat(text), subject, { ...opts, knownPeople: ['JR Smith'] });
    expect(pieces(text, out)).toEqual([
      ['JR', 'subject'],
      ['Smith', 'tp_name'],
    ]);
  });
  it('mention covering a known name collapses to one span', () => {
    const text = 'ping @Sam Patel now';
    const out = detectSpans(flat(text, [{ start: 5, end: 15, accountId: 'acc-sam' }]), subject, { ...opts, knownPeople: ['Sam Patel'] });
    expect(pieces(text, out)).toEqual([['@Sam Patel', 'tp_mention']]);
  });
  it('returns spans sorted and non-overlapping on a busy line', () => {
    const text = 'Jordan Rivers <jordan.rivers@example.com> and Sam Patel <sam.patel@example.com> 07700 900123 E-20931';
    const out = detectSpans(flat(text), subject, { knownPeople: ['Sam Patel'], idPatterns: ['E-\\d{5}'] });
    for (let i = 1; i < out.length; i++) expect(out[i]!.start).toBeGreaterThanOrEqual(out[i - 1]!.end);
    expect(out.map((s) => s.type)).toEqual(['subject', 'subject', 'tp_name', 'tp_email', 'tp_phone', 'tp_id']);
  });
});

describe('specialCategoryHints', () => {
  it('flags health and diet', () => {
    const h = specialCategoryHints('Jordan is vegetarian and has a nut allergy');
    expect(h).toContain('health');
    expect(h).toContain('diet');
  });
  it('flags religion and trade union', () => {
    expect(specialCategoryHints('Takes Friday prayer breaks')).toContain('religion');
    expect(specialCategoryHints('She is a trade union rep')).toContain('trade union');
  });
  it('returns nothing for plain text and does not flag "European Union"', () => {
    expect(specialCategoryHints('Quarterly roadmap review')).toEqual([]);
    expect(specialCategoryHints('The European Union rules')).toEqual([]);
  });
});

describe('first names of known people', () => {
  const known = ['Sam Patel', 'Priya Nair', 'Tom Nair'];
  it('a lone unique first name is tp_name', () => {
    expect(run('Sam to follow up with Priya', { knownPeople: known })).toEqual([
      ['Sam', 'tp_name'],
      ['Priya', 'tp_name'],
    ]);
  });
  it('matches the full name case-insensitively and a capitalised first name, as one span each', () => {
    expect(run('sam patel and SAM agreed', { knownPeople: known })).toEqual([
      ['sam patel', 'tp_name'],
      ['SAM', 'tp_name'],
    ]);
  });
  it('a first name alone needs a capital: ordinary words are not names', () => {
    expect(run('a short grace period', { knownPeople: ['Grace Okoye'] })).toEqual([]);
    expect(run('we will ship it', { knownPeople: ['Will Turner'] })).toEqual([]);
    expect(run('Grace agreed', { knownPeople: ['Grace Okoye'] })).toEqual([['Grace', 'tp_name']]);
  });
  it('a first name shared by two known people is still redacted (fail safe: adding a person never un-redacts)', () => {
    expect(run('Priya Nair met Priya', { knownPeople: ['Priya Nair', 'Priya Shah'] })).toEqual([['Priya Nair', 'tp_name'], ['Priya', 'tp_name']]);
    expect(run('Sam said hi', { knownPeople: ['Sam Patel'] })).toEqual([['Sam', 'tp_name']]);
    expect(run('Sam said hi', { knownPeople: ['Sam Patel', 'Sam Okoro'] })).toEqual([['Sam', 'tp_name']]);
  });
  it("a known name made only of the subject's name tokens is never tp_name (surname alone, reordered)", () => {
    expect(run('Rivers was late; Rivers Jordan too', { knownPeople: ['Rivers', 'Rivers Jordan', 'Sam Patel'] }).filter(([, t]) => t === 'tp_name')).toEqual([]);
  });
  it("the subject's first name is never tp_name", () => {
    expect(run('Jordan Lee and Jordan', { knownPeople: ['Jordan Lee'] })).toEqual([
      ['Jordan', 'subject_ambiguous'],
      ['Lee', 'tp_name'],
      ['Jordan', 'subject_ambiguous'],
    ]);
  });
  it('does not take part of an email or a mention', () => {
    const t = 'sam.patel@example.com @Sam Patel';
    const out = run(t, { knownPeople: known }, subject, [{ start: 22, end: 32, accountId: 'acc-sam' }]);
    expect(out).toEqual([['sam.patel@example.com', 'tp_email'], ['@Sam Patel', 'tp_mention']]);
  });
});
