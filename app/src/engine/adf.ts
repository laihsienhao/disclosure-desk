import type { AdfNode, FlatText } from './types';

const INLINE = new Set(['text', 'mention', 'hardBreak', 'status', 'emoji', 'date', 'inlineCard']);

interface State { text: string; mentions: FlatText['mentions'] }

function dateText(ts: unknown): string {
  const n = typeof ts === 'string' ? Number(ts) : ts;
  // Outside +-8.64e15 ms a Date is invalid and toISOString throws.
  if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 8.64e15) return '';
  return new Date(n).toISOString().slice(0, 10);
}

function walk(node: AdfNode, st: State): void {
  switch (node.type) {
    case 'text': st.text += node.text ?? ''; return;
    case 'hardBreak': st.text += '\n'; return;
    case 'mention': {
      const id = typeof node.attrs?.id === 'string' ? node.attrs.id : '';
      const shown = typeof node.attrs?.text === 'string' && node.attrs.text ? node.attrs.text : `@${id}`;
      const start = st.text.length;
      st.text += shown;
      st.mentions.push({ start, end: st.text.length, accountId: id });
      return;
    }
    case 'status': case 'emoji': {
      const s = node.attrs?.text;
      if (typeof s === 'string') st.text += s;
      return;
    }
    case 'date': {
      const s = node.attrs?.text;
      st.text += typeof s === 'string' ? s : dateText(node.attrs?.timestamp);
      return;
    }
  }
  const kids = node.content;
  if (!kids) return;
  const inCell = node.type === 'tableCell' || node.type === 'tableHeader';
  let prev: AdfNode | undefined;
  let wroteAny = false;
  for (const k of kids) {
    const before = st.text.length;
    if (prev && wroteAny) {
      const bothInline = INLINE.has(prev.type) && INLINE.has(k.type);
      if (!bothInline) {
        if (node.type === 'tableRow') st.text += ' | ';
        else st.text += inCell ? ' ' : '\n';
      }
    }
    const sepLen = st.text.length - before;
    walk(k, st);
    const produced = st.text.length - before - sepLen;
    // Unknown leaves produce nothing: drop the separator we just added.
    if (produced === 0 && sepLen > 0 && !INLINE.has(k.type) && !k.content?.length) {
      st.text = st.text.slice(0, before);
      continue;
    }
    wroteAny = true;
    prev = k;
  }
}

export function flattenAdf(doc: AdfNode): FlatText {
  const st: State = { text: '', mentions: [] };
  walk(doc, st);
  return { text: st.text, mentions: st.mentions };
}
