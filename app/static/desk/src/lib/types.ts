/**
 * Resolver payload types, imported type-only from the backend so the Desk and the resolvers cannot
 * drift apart. `import type` is erased at build time: no backend code reaches the bundle.
 */
export type { CloseResult } from '../../../../src/services/closeCase';
export type { ItemSummary, CaseDetail, PackStatus } from '../../../../src/resolvers/handlers';
export type { Case, HoldEvent, Proposal, SearchRun, Decision, CaseStatus } from '../../../../src/store/types';
export type { ItemView, NotVisible } from '../../../../src/services/review';
export type { SearchProgress } from '../../../../src/services/search';
export type { PackProgress, PackResult } from '../../../../src/services/packService';
export type { DriftPage } from '../../../../src/services/hold';
export type { Deadline, Pause, Span, SpanType, SubjectProfile, Regime } from '../../../../src/engine/types';
export type { Override } from '../../../../src/engine/policy';

import type { ItemView, NotVisible } from '../../../../src/services/review';
export type ItemViewResult = ItemView | NotVisible;

/** listCases row. */
export interface CaseRow {
  id: string; status: import('../../../../src/store/types').CaseStatus; regime: 'EU' | 'UK'; receivedOn: string; subjectName: string;
  ownerAccountId: string; createdAt: string; dueOn: string; finalDueOn: string; holdEvents: number; holdGone: number;
}
