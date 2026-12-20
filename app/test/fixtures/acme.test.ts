import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flattenAdf } from '../../src/engine/adf';
import type { AdfNode } from '../../src/engine/types';

const dir = fileURLToPath(new URL('../../../fixtures/acme/', import.meta.url));
const json = <T>(p: string): T => JSON.parse(readFileSync(dir + p, 'utf8')) as T;

interface Key {
  knownPeople: string[];
  files: Record<string, Array<{ text: string; type: string }>>;
  decoyFiles: string[];
  aliasOnlyFiles: string[];
  expectedExemptions: Record<string, string>;
  exemptionEvidence: Record<string, string>;
}
const key = json<Key>('answer-key.json');
const pageNames = readdirSync(dir + 'pages').filter((f) => f.endsWith('.adf.json')).sort();
const comments = json<Array<{ pageFile: string; adf: AdfNode }>>('comments.json');
const docFor = (k: string): AdfNode =>
  k.startsWith('comment:') ? comments[Number(k.slice(8))]!.adf : json<AdfNode>('pages/' + k);
const textFor = (k: string) => flattenAdf(docFor(k)).text;
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

describe('acme fixtures', () => {
  it('has 14 valid ADF pages numbered 01..14', () => {
    expect(pageNames).toHaveLength(14);
    pageNames.forEach((n, i) => expect(n.startsWith(String(i + 1).padStart(2, '0') + '-')).toBe(true));
    for (const n of pageNames) {
      const d = docFor(n);
      expect(d.type).toBe('doc');
      expect((d as unknown as { version: number }).version).toBe(1);
      expect(d.content?.length).toBeGreaterThan(0);
    }
  });

  it('has the subject profile', () => {
    const s = json<Record<string, unknown>>('subject.json');
    expect(s).toMatchObject({ fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: ['E-10442'], firstName: 'Jordan' });
  });

  it('has about 8 comments on pages 2, 3, 4 and 13', () => {
    expect(comments.length).toBeGreaterThanOrEqual(7);
    expect(comments.length).toBeLessThanOrEqual(9);
    for (const c of comments) expect(pageNames).toContain(c.pageFile);
    expect(new Set(comments.map((c) => c.pageFile.slice(0, 2)))).toEqual(new Set(['02', '03', '04', '13']));
  });

  it('answer key covers every doc and each key text occurs in its flattened doc', () => {
    for (const n of pageNames) expect(Object.keys(key.files)).toContain(n);
    comments.forEach((_, i) => expect(Object.keys(key.files)).toContain(`comment:${i}`));
    for (const [k, entries] of Object.entries(key.files)) {
      const t = textFor(k);
      const wanted = new Map<string, number>();
      for (const e of entries) wanted.set(e.text, (wanted.get(e.text) ?? 0) + 1);
      for (const [text, n] of wanted) expect(count(t, text), `${k}: "${text}"`).toBeGreaterThanOrEqual(n);
    }
  });

  it('uses only reserved fictional contact data', () => {
    for (const entries of Object.values(key.files)) {
      for (const e of entries) {
        if (e.type === 'tp_email' || (e.type === 'subject' && e.text.includes('@') && !e.text.startsWith('@'))) {
          expect(e.text.endsWith('@example.com')).toBe(true);
        }
        if (e.type === 'tp_phone') {
          expect(e.text).toMatch(/^(?:\+44 ?20 7946 0\d{3}|020 7946 0\d{3}|0?7700 900\d{3}|01632 960 ?\d{3}|(?:\d{3}-|\(\d{3}\) )?555-01\d{2})$/);
        }
      }
    }
  });

  it('has the required hint pages, decoys and alias-only pages', () => {
    expect(key.decoyFiles).toEqual(['09-finance-month-end-close.adf.json', '10-expense-policy-qa.adf.json']);
    expect(key.aliasOnlyFiles).toEqual(['03-sprint-42-retro.adf.json', '05-interview-debrief-qa-lead.adf.json']);
    expect(Object.values(key.expectedExemptions).sort()).toEqual(['confidential reference', 'legal privilege', 'management forecast']);
    expect(Object.keys(key.exemptionEvidence).sort()).toEqual(Object.keys(key.expectedExemptions).sort());
    for (const [f, evidence] of Object.entries(key.exemptionEvidence)) expect(textFor(f).toLowerCase()).toContain(evidence);
    expect(textFor('02-one-to-one-notes.adf.json')).toContain('14 Nov: Jordan pushed back hard in planning; Sam to follow up on attitude.');
    expect(textFor('11-team-offsite-logistics.adf.json')).toMatch(/allerg|vegetarian|diet/i);
    expect(textFor('05-interview-debrief-qa-lead.adf.json')).toContain('the new QA lead');
    expect(textFor('03-sprint-42-retro.adf.json')).toMatch(/\bJR\b/);
    expect(textFor('09-finance-month-end-close.adf.json')).toContain('Jordan Lee (Finance)');
  });

  it('keeps alias-only pages and the negative control free of the subject name', () => {
    for (const f of [...key.aliasOnlyFiles, '14-office-move.adf.json']) expect(textFor(f)).not.toMatch(/Jordan|Rivers/);
    expect(key.files['14-office-move.adf.json']!.some((e) => e.type === 'subject' || e.type === 'subject_ambiguous')).toBe(false);
  });
});

describe('acme fixtures: reported gaps', () => {
  it('lists surname-only subject references and they exist in the pages', () => {
    const k = key as unknown as { outOfScopeSubjectReferences: Array<{ file: string; text: string }> };
    expect(k.outOfScopeSubjectReferences.length).toBeGreaterThan(0);
    for (const o of k.outOfScopeSubjectReferences) expect(textFor(o.file)).toContain(o.text);
  });
  it('uses no famous real names', () => {
    expect(JSON.stringify(key)).not.toMatch(/Owen Hart/);
  });
  it('knows the decoy owner so his surname is redacted', () => {
    expect(key.knownPeople).toContain('Jordan Lee');
  });
});
