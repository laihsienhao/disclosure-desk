// Generated layout: the Acme fixtures bundled into the app by JSON import.
import type { AdfNode } from '../engine/types';
import subjectJson from '../../../fixtures/acme/subject.json';
import commentsJson from '../../../fixtures/acme/comments.json';
import p01 from '../../../fixtures/acme/pages/01-team-directory.adf.json';
import p02 from '../../../fixtures/acme/pages/02-one-to-one-notes.adf.json';
import p03 from '../../../fixtures/acme/pages/03-sprint-42-retro.adf.json';
import p04 from '../../../fixtures/acme/pages/04-incident-review-inc-311.adf.json';
import p05 from '../../../fixtures/acme/pages/05-interview-debrief-qa-lead.adf.json';
import p06 from '../../../fixtures/acme/pages/06-advice-from-counsel.adf.json';
import p07 from '../../../fixtures/acme/pages/07-org-planning-2027-draft.adf.json';
import p08 from '../../../fixtures/acme/pages/08-reference-request.adf.json';
import p09 from '../../../fixtures/acme/pages/09-finance-month-end-close.adf.json';
import p10 from '../../../fixtures/acme/pages/10-expense-policy-qa.adf.json';
import p11 from '../../../fixtures/acme/pages/11-team-offsite-logistics.adf.json';
import p12 from '../../../fixtures/acme/pages/12-onboarding-checklist.adf.json';
import p13 from '../../../fixtures/acme/pages/13-release-3-2-sign-off.adf.json';
import p14 from '../../../fixtures/acme/pages/14-office-move.adf.json';

export const PAGES: Array<{ file: string; adf: AdfNode }> = [
  { file: '01-team-directory.adf.json', adf: p01 as AdfNode },
  { file: '02-one-to-one-notes.adf.json', adf: p02 as AdfNode },
  { file: '03-sprint-42-retro.adf.json', adf: p03 as AdfNode },
  { file: '04-incident-review-inc-311.adf.json', adf: p04 as AdfNode },
  { file: '05-interview-debrief-qa-lead.adf.json', adf: p05 as AdfNode },
  { file: '06-advice-from-counsel.adf.json', adf: p06 as AdfNode },
  { file: '07-org-planning-2027-draft.adf.json', adf: p07 as AdfNode },
  { file: '08-reference-request.adf.json', adf: p08 as AdfNode },
  { file: '09-finance-month-end-close.adf.json', adf: p09 as AdfNode },
  { file: '10-expense-policy-qa.adf.json', adf: p10 as AdfNode },
  { file: '11-team-offsite-logistics.adf.json', adf: p11 as AdfNode },
  { file: '12-onboarding-checklist.adf.json', adf: p12 as AdfNode },
  { file: '13-release-3-2-sign-off.adf.json', adf: p13 as AdfNode },
  { file: '14-office-move.adf.json', adf: p14 as AdfNode },
];
export const COMMENTS = commentsJson as unknown as Array<{ pageFile: string; adf: AdfNode }>;
export const SAMPLE_SUBJECT = subjectJson as { accountId?: string; fullNames: string[]; aliases: string[]; emails: string[]; ids: string[]; firstName?: string };
/**
 * The sample's fictional colleagues (fixtures/acme/answer-key.json `knownPeople`; a test keeps the two equal).
 * The sample pages are created by the app and most colleagues are named in plain text, not @mentioned, so a
 * search can't learn these names from authors or mentions: the loader adds them to the sample case instead.
 * Jordan Lee is the decoy colleague who shares the subject's first name; the subject's own names are never here.
 */
export const SAMPLE_COLLEAGUES: readonly string[] = [
  'Siobhan Byrne', 'Chris Walker', 'Gareth Pryce', 'Helen Marsh', 'Nadia Karim', 'Grace Adeyemi', 'Kate Simmons', 'Raj Mehta',
  'Jordan Lee', 'Tom Hadley', 'Kwame Mensah', 'Megan Doherty', 'Ruth Abrams', 'Sam Patel', 'Tom Nowak',
];
