import { describe, it, expect } from 'vitest';
import { planQueries } from '../../src/engine/cql';
import type { SubjectProfile } from '../../src/engine/types';

const TYPES = 'type in (page, blogpost, comment)';

const base: SubjectProfile = {
  accountId: 'acc-1',
  fullNames: ['Jordan Rivers'],
  aliases: ['J. Rivers'],
  emails: ['jordan@example.com'],
  ids: ['EMP-1001'],
  firstName: 'Jordan',
};

describe('planQueries account queries', () => {
  it('plans mention, creator and contributor first, in order, when accountId is set', () => {
    const plan = planQueries(base);
    expect(plan.slice(0, 3)).toEqual([
      { kind: 'mention', term: 'acc-1', cql: `mention = "acc-1" AND ${TYPES}` },
      { kind: 'creator', term: 'acc-1', cql: `creator = "acc-1" AND ${TYPES}` },
      { kind: 'contributor', term: 'acc-1', cql: `contributor = "acc-1" AND ${TYPES}` },
    ]);
  });

  it('plans no account queries without an accountId', () => {
    const plan = planQueries({ ...base, accountId: undefined });
    expect(plan.some((q) => ['mention', 'creator', 'contributor'].includes(q.kind))).toBe(false);
  });

  it('plans no account queries for an empty accountId', () => {
    const plan = planQueries({ ...base, accountId: '' });
    expect(plan.some((q) => ['mention', 'creator', 'contributor'].includes(q.kind))).toBe(false);
  });
});

describe('planQueries text queries', () => {
  it('plans a phrase text query for each name, alias, email and id', () => {
    const plan = planQueries(base);
    const texts = plan.filter((q) => q.kind === 'text');
    expect(texts.map((q) => q.term)).toEqual(['Jordan Rivers', 'J. Rivers', 'jordan@example.com', 'EMP-1001']);
    expect(texts[0]!.cql).toBe(`text ~ "\\"Jordan Rivers\\"" AND ${TYPES}`);
  });

  it('places text queries after account queries', () => {
    const kinds = planQueries(base).map((q) => q.kind);
    expect(kinds.indexOf('text')).toBeGreaterThan(kinds.indexOf('contributor'));
  });

  it('de-duplicates terms case-insensitively', () => {
    const plan = planQueries({
      ...base,
      fullNames: ['Jordan Rivers', 'jordan rivers'],
      aliases: ['JORDAN RIVERS', 'J. Rivers'],
      emails: ['Jordan@Example.com'],
      ids: ['jordan@example.com'],
    });
    const terms = plan.filter((q) => q.kind === 'text').map((q) => q.term);
    expect(terms).toEqual(['Jordan Rivers', 'J. Rivers', 'Jordan@Example.com']);
  });

  it('skips empty and whitespace-only terms', () => {
    const plan = planQueries({ ...base, fullNames: ['  ', ''], aliases: [], emails: [], ids: [] });
    expect(plan.filter((q) => q.kind === 'text').map((q) => q.term)).toEqual([]);
  });

  it('escapes inner double quotes so they cannot break or inject into the CQL', () => {
    const plan = planQueries({ ...base, fullNames: ['O"Brien'], aliases: [], emails: [], ids: [], accountId: undefined });
    expect(plan).toEqual([
      { kind: 'text', term: 'O"Brien', cql: `text ~ "\\"O\\"Brien\\"" AND ${TYPES}` },
    ]);
  });

  it('escapes backslashes so a trailing backslash cannot escape the closing quote', () => {
    const plan = planQueries({ ...base, fullNames: ['Eve\\'], aliases: [], emails: [], ids: [], accountId: undefined });
    expect(plan[0]!.cql).toBe(`text ~ "\\"Eve\\\\\\"" AND ${TYPES}`);
  });

  it('escapes an accountId containing quotes or backslashes', () => {
    const plan = planQueries({ ...base, accountId: 'a"b\\c' });
    expect(plan[0]!.cql).toBe(`mention = "a\\"b\\\\c" AND ${TYPES}`);
  });
});

describe('planQueries first-name queries', () => {
  it('adds no firstName queries without firstNameSpaces', () => {
    expect(planQueries(base).some((q) => q.kind === 'firstName')).toBe(false);
    expect(planQueries(base, { firstNameSpaces: [] }).some((q) => q.kind === 'firstName')).toBe(false);
  });

  it('adds a firstName query scoped to the given spaces', () => {
    const plan = planQueries(base, { firstNameSpaces: ['ENG', 'HR'] });
    const first = plan.filter((q) => q.kind === 'firstName');
    expect(first).toEqual([
      { kind: 'firstName', term: 'Jordan', cql: `text ~ "Jordan" AND space in ("ENG","HR") AND ${TYPES}` },
    ]);
  });

  it('escapes space keys', () => {
    const plan = planQueries(base, { firstNameSpaces: ['A"B'] });
    expect(plan.find((q) => q.kind === 'firstName')!.cql).toBe(`text ~ "Jordan" AND space in ("A\\"B") AND ${TYPES}`);
  });

  it('adds no firstName query when the subject has no firstName', () => {
    const plan = planQueries({ ...base, firstName: undefined }, { firstNameSpaces: ['ENG'] });
    expect(plan.some((q) => q.kind === 'firstName')).toBe(false);
  });
});

describe('planQueries output', () => {
  it('returns only plain objects with kind, term and cql', () => {
    for (const q of planQueries(base, { firstNameSpaces: ['ENG'] })) {
      expect(Object.keys(q).sort()).toEqual(['cql', 'kind', 'term']);
    }
  });

});

describe('planQueries alias phrases (stop words)', () => {
  const only = (aliases: string[], fullNames: string[] = []) =>
    planQueries({ fullNames, aliases, emails: [], ids: [] }).filter((q) => q.kind === 'text');

  it('drops one leading article from an alias in the CQL phrase only; the term keeps the full alias', () => {
    const [q1, q2, q3] = only(['the new QA lead', 'A team lead', 'An office manager']);
    expect(q1).toEqual({ kind: 'text', term: 'the new QA lead', cql: `text ~ "\\"new QA lead\\"" AND ${TYPES}` });
    expect(q2!.cql).toBe(`text ~ "\\"team lead\\"" AND ${TYPES}`);
    expect(q3!.cql).toBe(`text ~ "\\"office manager\\"" AND ${TYPES}`);
  });

  it('strips only one article, only as a whole leading word, never leaving an empty phrase', () => {
    const qs = only(['The the lead', 'Theo Ray', 'the', 'Another lead']);
    expect(qs.map((q) => q.cql)).toEqual([
      `text ~ "\\"the lead\\"" AND ${TYPES}`,
      `text ~ "\\"Theo Ray\\"" AND ${TYPES}`,
      `text ~ "\\"the\\"" AND ${TYPES}`,
      `text ~ "\\"Another lead\\"" AND ${TYPES}`,
    ]);
  });

  it('leaves full names alone, and does not plan the same phrase twice', () => {
    expect(only([], ['The Edge'])[0]!.cql).toBe(`text ~ "\\"The Edge\\"" AND ${TYPES}`);
    expect(only(['the new QA lead', 'new QA lead']).map((q) => q.term)).toEqual(['the new QA lead']);
  });
});
