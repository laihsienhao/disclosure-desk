import type { PlannedQuery, SubjectProfile } from './types';

const TYPES = 'type in (page, blogpost, comment)';

/** Attachments are out of scope: flagged for manual review only. Added to every search run's note and to the pack. */
export const ATTACHMENTS_NOTE = 'Attachments are not searched or read by Disclosure Desk: a reviewer must check the attachments of the found pages separately.';

/** Escape a value for use inside a double-quoted CQL string. Backslashes first, then quotes. */
const esc = (v: string): string => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** Phrase form used for full names, aliases, emails and ids: text ~ "\"<term>\"". */
const phrase = (term: string): string => `"\\"${esc(term)}\\""`;

/**
 * The phrase searched for an alias. Confluence's index drops English stop words, so a phrase that starts
 * with an article ("the new QA lead") may not match reliably: one leading "the", "a" or "an" is dropped
 * from the CQL phrase only, because the search index drops it as a stop word. Detection and highlighting keep the full alias.
 */
export function aliasPhrase(alias: string): string {
  const m = /^(?:the|a|an)\s+(\S.*)$/is.exec(alias);
  return m ? m[1]! : alias;
}

export function planQueries(
  subject: SubjectProfile,
  opts: { firstNameSpaces?: string[] } = {},
): PlannedQuery[] {
  const plan: PlannedQuery[] = [];

  const accountId = subject.accountId?.trim() ?? '';
  if (accountId) {
    const q = `"${esc(accountId)}"`;
    plan.push({ kind: 'mention', term: accountId, cql: `mention = ${q} AND ${TYPES}` });
    plan.push({ kind: 'creator', term: accountId, cql: `creator = ${q} AND ${TYPES}` });
    plan.push({ kind: 'contributor', term: accountId, cql: `contributor = ${q} AND ${TYPES}` });
  }

  // De-duplicated by the phrase actually searched (case-insensitive); `term` keeps the name or alias as entered.
  const seen = new Set<string>();
  const textTerms: [string, string][] = [
    ...subject.fullNames.map((t) => [t, t] as [string, string]),
    ...subject.aliases.map((t) => [t, aliasPhrase(t.trim())] as [string, string]),
    ...[...subject.emails, ...subject.ids].map((t) => [t, t] as [string, string]),
  ];
  for (const [raw, rawSearched] of textTerms) {
    const term = raw.trim();
    const searched = rawSearched.trim();
    const key = searched.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    plan.push({ kind: 'text', term, cql: `text ~ ${phrase(searched)} AND ${TYPES}` });
  }

  const spaces = (opts.firstNameSpaces ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const firstName = subject.firstName?.trim() ?? '';
  if (firstName && spaces.length > 0) {
    const spaceList = spaces.map((s) => `"${esc(s)}"`).join(',');
    plan.push({
      kind: 'firstName',
      term: firstName,
      cql: `text ~ "${esc(firstName)}" AND space in (${spaceList}) AND ${TYPES}`,
    });
  }

  return plan;
}
