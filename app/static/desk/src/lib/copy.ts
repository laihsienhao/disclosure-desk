/** Shared labels and strings, so the same word means the same thing on every screen. */
export const STEPS = ['Search', 'Check', 'Review', 'Send'] as const;
export type Step = (typeof STEPS)[number];

export const STEP_PURPOSE: Record<Step, string> = {
  Search: 'Find pages and comments about the requester.',
  Check: 'Confirm who each first-name match is about.',
  Review: 'Disclose or withhold each result.',
  Send: 'Build the pack.',
};

export const DECISION = { include: 'Disclose', holdBack: 'Withhold', notThisPerson: 'Not about this person' } as const;

export const DISCLAIMER = 'This app does not give legal advice.';

export const caseTitle = (subjectName: string): string => `DSAR: ${subjectName || '(no name)'}`;
