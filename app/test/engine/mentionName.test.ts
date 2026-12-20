import { describe, it, expect } from 'vitest';
import { flattenAdf } from '../../src/engine/adf';
import { detectSpans } from '../../src/engine/detect';
import type { AdfNode } from '../../src/engine/types';

const doc = (mentionId: string, text: string): AdfNode => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: mentionId, text } }, { type: 'text', text: ' joined the call.' }] }] } as AdfNode);
const base = { fullNames: ['Jordan Rivers'], aliases: [], emails: [], ids: [], firstName: 'Jordan' };
const subj = { ...base, matchMentionsByName: true };
const types = (d: AdfNode, s: typeof base & { matchMentionsByName?: boolean; accountId?: string }) => detectSpans(flattenAdf(d), s, { knownPeople: [], idPatterns: [] }).map((x) => x.type);

describe('mention of the subject when the case has no accountId (sample case)', () => {
  it('classes a mention whose display name is the subject as subject', () => {
    const spans = detectSpans(flattenAdf(doc('712020:x-1', '@Jordan Rivers')), subj, { knownPeople: [], idPatterns: [] });
    expect(spans.map((s) => s.type)).toEqual(['subject']);
  });
  it('still classes other mentions as tp_mention', () => {
    const spans = detectSpans(flattenAdf(doc('712020:x-2', '@Sam Patel')), subj, { knownPeople: [], idPatterns: [] });
    expect(spans.map((s) => s.type)).toEqual(['tp_mention']);
  });
  it('an accountId, when set, still decides: a different id with the subject name is not trusted blindly', () => {
    const spans = detectSpans(flattenAdf(doc('712020:other', '@Jordan Rivers')), { ...subj, accountId: '712020:real' }, { knownPeople: [], idPatterns: [] });
    expect(spans.map((s) => s.type)).toEqual(['tp_mention']);
  });
  it('without the flag, a same-named mention with an unknown accountId is NOT the subject', () => {
    expect(types(doc('712020:stranger', '@Jordan Rivers'), base)).toEqual(['tp_mention']);
  });
  it('with the flag, the decoy Jordan Lee and a bare @Jordan are not the subject', () => {
    expect(types(doc('712020:d', '@Jordan Lee'), subj)).toEqual(['tp_mention']);
    expect(types(doc('712020:d', '@Jordan'), subj)).toEqual(['tp_mention']);
  });
  it('a case with an accountId ignores the flag', () => {
    expect(types(doc('712020:real', '@Jordan Rivers'), { ...subj, accountId: '712020:real' })).toEqual(['subject']);
    expect(types(doc('712020:other', '@Jordan Rivers'), { ...subj, accountId: '712020:real' })).toEqual(['tp_mention']);
  });
});
