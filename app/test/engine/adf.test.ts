import { describe, it, expect } from 'vitest';
import { flattenAdf } from '../../src/engine/adf';
import type { AdfNode } from '../../src/engine/types';

const t = (text: string, marks?: unknown): AdfNode => ({ type: 'text', text, ...(marks ? { marks } : {}) } as AdfNode);
const p = (...c: AdfNode[]): AdfNode => ({ type: 'paragraph', content: c });
const doc = (...c: AdfNode[]): AdfNode => ({ type: 'doc', content: c });

describe('flattenAdf', () => {
  it('joins paragraphs, headings and list items with newlines', () => {
    const d = doc(
      { type: 'heading', attrs: { level: 1 }, content: [t('Title')] },
      p(t('Body')),
      { type: 'bulletList', content: [
        { type: 'listItem', content: [p(t('one'))] },
        { type: 'listItem', content: [p(t('two'))] },
      ] },
    );
    expect(flattenAdf(d).text).toBe('Title\nBody\none\ntwo');
  });
  it('joins table cells with " | " and rows with newline', () => {
    const cell = (s: string): AdfNode => ({ type: 'tableCell', content: [p(t(s))] });
    const d = doc({ type: 'table', content: [
      { type: 'tableRow', content: [cell('a'), cell('b')] },
      { type: 'tableRow', content: [cell('c'), cell('d')] },
    ] });
    expect(flattenAdf(d).text).toBe('a | b\nc | d');
  });
  it('records mention spans covering the text exactly, using attrs.id', () => {
    const d = doc(p(t('Hi '), { type: 'mention', attrs: { id: 'acc-1', text: '@Sam Patel' } }, t(' ok')));
    const r = flattenAdf(d);
    expect(r.text).toBe('Hi @Sam Patel ok');
    expect(r.mentions).toEqual([{ start: 3, end: 13, accountId: 'acc-1' }]);
    expect(r.text.slice(3, 13)).toBe('@Sam Patel');
  });
  it('mention without text falls back to @accountId', () => {
    const r = flattenAdf(doc(p({ type: 'mention', attrs: { id: 'acc-2' } })));
    expect(r.text).toBe('@acc-2');
    expect(r.mentions).toEqual([{ start: 0, end: 6, accountId: 'acc-2' }]);
  });
  it('mention offsets are right on later lines', () => {
    const r = flattenAdf(doc(p(t('first')), p({ type: 'mention', attrs: { id: 'x', text: '@Al' } })));
    expect(r.mentions[0]).toEqual({ start: 6, end: 9, accountId: 'x' });
  });
  it('hardBreak becomes newline', () => {
    expect(flattenAdf(doc(p(t('a'), { type: 'hardBreak' }, t('b')))).text).toBe('a\nb');
  });
  it('recurses into unknown containers and skips unknown leaves', () => {
    const d = doc(
      { type: 'bodiedExtension', content: [p(t('inside'))] },
      { type: 'media', attrs: { id: 'm' } },
      p(t('after')),
    );
    expect(flattenAdf(d).text).toBe('inside\nafter');
  });
  it('status, emoji and date nodes contribute text', () => {
    const d = doc(p(
      { type: 'status', attrs: { text: 'DONE' } }, t(' '),
      { type: 'emoji', attrs: { text: '😀' } }, t(' '),
      { type: 'date', attrs: { timestamp: '1700000000000' } },
    ));
    expect(flattenAdf(d).text).toBe('DONE 😀 2023-11-14');
  });
  it('an out-of-range date timestamp gives no text instead of throwing', () => {
    const d = doc(p(t('a '), { type: 'date', attrs: { timestamp: '9e15' } }, { type: 'date', attrs: { timestamp: -9e15 } }, t('b')));
    expect(flattenAdf(d).text).toBe('a b');
  });
  it('marks do not change text', () => {
    expect(flattenAdf(doc(p(t('bold', [{ type: 'strong' }]), t(' x')))).text).toBe('bold x');
  });
  it('empty doc', () => {
    expect(flattenAdf({ type: 'doc' })).toEqual({ text: '', mentions: [] });
  });
});
