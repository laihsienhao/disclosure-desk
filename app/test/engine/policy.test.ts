import { describe, it, expect } from 'vitest';
import { redactionSet, renderRedacted } from '../../src/engine/policy';
import type { Span, FlatText, SpanType } from '../../src/engine/types';

const mk = (start: number, end: number, type: SpanType): Span => ({ start, end, type });
const spans: Span[] = [
  mk(0, 3, 'subject'), mk(4, 7, 'subject_ambiguous'), mk(8, 11, 'tp_name'), mk(12, 15, 'tp_mention'),
  mk(16, 19, 'tp_email'), mk(20, 23, 'tp_phone'), mk(24, 27, 'tp_id'),
];
const types = (s: Span[]) => s.map((x) => x.type);

describe('redactionSet', () => {
  it('default redacts all tp_*, never subject', () => {
    expect(types(redactionSet(spans, { discloseStaffNames: false }, []))).toEqual(['tp_name', 'tp_mention', 'tp_email', 'tp_phone', 'tp_id']);
  });
  it('discloseStaffNames reveals names and mentions only', () => {
    expect(types(redactionSet(spans, { discloseStaffNames: true }, []))).toEqual(['tp_email', 'tp_phone', 'tp_id']);
  });
  it('unknown span types are redacted by default', () => {
    const r = redactionSet([mk(0, 2, 'weird' as SpanType)], { discloseStaffNames: true }, []);
    expect(r).toHaveLength(1);
  });
  it('reveal override reveals a phone', () => {
    const r = redactionSet(spans, { discloseStaffNames: false }, [{ start: 20, end: 23, action: 'reveal' }]);
    expect(types(r)).not.toContain('tp_phone');
  });
  it('redact override on plain text adds a third-party span', () => {
    const r = redactionSet(spans, { discloseStaffNames: false }, [{ start: 30, end: 35, action: 'redact' }]);
    expect(r[r.length - 1]).toEqual({ start: 30, end: 35, type: 'tp_name' });
  });
  it('redact override overlapping an existing span yields no overlaps', () => {
    const r = redactionSet(spans, { discloseStaffNames: false }, [{ start: 9, end: 14, action: 'redact' }]);
    for (let i = 1; i < r.length; i++) expect(r[i]!.start).toBeGreaterThanOrEqual(r[i - 1]!.end);
    expect(r.some((s) => s.start <= 9 && s.end >= 14)).toBe(true);
  });
});

describe('renderRedacted', () => {
  it('uses exact labels and leaks no sentinel characters', () => {
    const text = 'Hi QQQQ and ZZZZ at XQXQ@e.com now';
    const flat: FlatText = { text, mentions: [] };
    const a = text.indexOf('QQQQ'), b = text.indexOf('ZZZZ'), c = text.indexOf('XQXQ@e.com');
    const out = renderRedacted(flat, [mk(c, c + 10, 'tp_email'), mk(a, a + 4, 'tp_name'), mk(b, b + 4, 'tp_mention')]);
    expect(out).toBe('Hi █████ [third party] and █████ [third party] at █████ [contact details] now');
    expect(out).not.toMatch(/[QZX]/);
  });
  it('labels phones and ids as contact details, overrides as third party', () => {
    const flat: FlatText = { text: 'abcdef', mentions: [] };
    expect(renderRedacted(flat, [mk(0, 2, 'tp_phone'), mk(4, 6, 'tp_id')])).toBe('█████ [contact details]cd█████ [contact details]');
  });
});
