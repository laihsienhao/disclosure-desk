import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { DISCLAIMER } from '../../src/engine/pack';

/**
 * Copy rules for user-visible strings: no em dash or spaced en dash, no banned marketing words,
 * no contractions, sentence case for buttons, headings and tabs.
 */
const ROOT = resolve(__dirname, '../..');

const SCANNED: string[] = [
  'static/desk/src',
  'src/frontend',
  'src/engine/pack.ts',
  'src/services/packService.ts',
  'src/resolvers',
  'src/services',
  'src/guarded.ts',
  'src/authz.ts',
  'src/sample',
  'src/actions',
  'src/mcp',
];

/** Files exempt from the copy rules, with the reason. Kept empty: every file follows them. */
const KNOWN_UNTIL: Record<string, string> = {};

const BANNED = /\b(seamless(ly)?|powerful|effortless(ly)?|unlock|leverage|robust|streamline|elevate|delve)\b|cutting-edge|helps you/i;
const DASH = /—| – /;
const PROPER = new Set(['Rovo', 'Confluence', 'Jordan', 'Rivers', 'UK', 'EU', 'GDPR', 'DSAR', 'Art', 'ID', 'IDs', 'CQL', 'UTC', 'Atlassian', 'Disclosure', 'Desk', 'Forge', 'Jira', 'Acme', 'Robotics', 'Settings']);
const TEXT_ATTRS = new Set(['label', 'title', 'header', 'description', 'aria-label', 'placeholder', 'content']);
const CASED_TAGS = new Set(['Button', 'Heading', 'Tab', 'ModalTitle', 'SectionMessageAction', 'EmptyState']);
const CASED_ATTRS = new Set(['label', 'title', 'header']);
/** Contractions such as can't, it's or you'll. Possessives (the requester's copy) do not match. */
const CONTRACTION = /\b[A-Za-z]+n['’]t\b|\b[A-Za-z]+['’](re|ve|ll|d|m)\b|\b(it|that|there|what|here|let|who|he|she|where)['’]s\b/i;

function files(p: string): string[] {
  const abs = join(ROOT, p);
  if (statSync(abs).isFile()) return [p];
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = join(p, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(rel);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [rel] : [];
  });
}

interface Found { file: string; line: number; text: string; cased: boolean }

function collect(file: string): Found[] {
  const src = ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Found[] = [];
  const add = (n: ts.Node, text: string, cased = false) => {
    if (!text.trim()) return;
    out.push({ file, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, text: text.trim(), cased });
  };
  const strings = (n: ts.Node, cased: boolean) => {
    const walk = (x: ts.Node) => {
      if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) add(x, x.text, cased);
      else if (ts.isTemplateExpression(x)) { add(x, x.head.text, cased); x.templateSpans.forEach((s) => add(s, s.literal.text, false)); x.templateSpans.forEach((s) => walk(s.expression)); return; }
      else if (ts.isJsxText(x)) add(x, x.text.replace(/\s+/g, ' '), cased);
      ts.forEachChild(x, walk);
    };
    walk(n);
  };
  const tagOf = (n: ts.Node): string | undefined => {
    const el = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : undefined;
    return el?.tagName.getText();
  };
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n)) {
      const parentTag = n.parent && ts.isJsxElement(n.parent) ? tagOf(n.parent) : undefined;
      add(n, n.text.replace(/\s+/g, ' '), !!parentTag && CASED_TAGS.has(parentTag) && n.parent.children.length === 1);
    } else if (ts.isJsxAttribute(n) && n.initializer && TEXT_ATTRS.has(n.name.getText())) {
      strings(n.initializer, CASED_ATTRS.has(n.name.getText()));
      return;
    } else if (ts.isJsxExpression(n) && n.expression && !ts.isJsxAttribute(n.parent)) {
      // {'text'} and ternaries of text inside JSX; skip style objects and class names.
      const p = n.parent;
      const tag = ts.isJsxElement(p) ? tagOf(p) : undefined;
      strings(n.expression, !!tag && CASED_TAGS.has(tag));
      return;
    } else if (ts.isNewExpression(n) && n.expression.getText() === 'Error') {
      n.arguments?.forEach((a) => strings(a, false));
      return;
    } else if (ts.isCallExpression(n) && /^(text|para|heading|link)$/.test(n.expression.getText()) && /engine\/pack|packService/.test(file)) {
      n.arguments.forEach((a) => strings(a, false));
      return;
    } else if (ts.isPropertyAssignment(n) && /^(message|text|label)$/.test(n.name.getText()) && /\.ts$/.test(file) === false) {
      strings(n.initializer, false);
      return;
    } else if (ts.isPropertyAssignment(n) && n.name.getText() === 'message') {
      strings(n.initializer, false);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  // Exported display constants in copy.ts and common labels.
  return out;
}

const titleCased = (t: string) => {
  const words = t.split(/\s+/).slice(1).map((w) => w.replace(/[^A-Za-z']/g, '')).filter(Boolean);
  const caps = words.filter((w) => /^[A-Z][a-z]/.test(w) && !PROPER.has(w));
  return caps.length >= 2;
};

describe('copy lint', () => {
  const all = SCANNED.flatMap(files).filter((f) => !(f in KNOWN_UNTIL));
  const found = all.flatMap(collect);
  const where = (f: Found) => `${f.file}:${f.line}: ${f.text.slice(0, 80)}`;

  it('scans a useful number of strings', () => { expect(found.length).toBeGreaterThan(50); });
  it('uses no em dash or spaced en dash', () => { expect(found.filter((f) => DASH.test(f.text)).map(where)).toEqual([]); });
  it('uses none of the banned words', () => { expect(found.filter((f) => BANNED.test(f.text)).map(where)).toEqual([]); });
  it('uses no contractions', () => { expect(found.filter((f) => CONTRACTION.test(f.text)).map(where)).toEqual([]); });
  it('uses sentence case for buttons, headings and tabs', () => { expect(found.filter((f) => f.cased && titleCased(f.text)).map(where)).toEqual([]); });
  it('shows the same disclaimer in the Desk as on the pack and Settings page', () => {
    expect(readFileSync(join(ROOT, 'static/desk/src/lib/copy.ts'), 'utf8')).toContain(`export const DISCLAIMER = '${DISCLAIMER}';`);
  });
  it('has no allowlisted files left', () => { expect(Object.keys(KNOWN_UNTIL)).toEqual([]); });
  it('only lists files that still exist', () => { for (const f of Object.keys(KNOWN_UNTIL)) expect(statSync(join(ROOT, f)).isFile()).toBe(true); });
});
