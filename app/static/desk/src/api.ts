import { invoke, rovo, router } from '@forge/bridge';
import { createSerialQueue } from './lib/serialQueue';
import { unwrapResult } from './lib/errors';
import type {
  Case, CaseDetail, CloseResult, CaseRow, DriftPage, HoldEvent, ItemSummary, ItemViewResult, PackResult, PackStatus, Pause, Proposal,
  SearchProgress, SearchRun, SubjectProfile, Decision,
} from './lib/types';

/**
 * Every resolver call goes through ONE serial queue: never two in flight at once, because several
 * resolvers read-modify-write the same KVS records (case, items, run state).
 */
const queue = createSerialQueue();
const call = <T>(name: string, payload: Record<string, unknown> = {}): Promise<T> =>
  queue.run(async () => unwrapResult((await invoke<T>(name, payload)) as T)); // a guard refusal becomes a thrown DeskError

export const api = {
  listCases: () => call<CaseRow[]>('listCases'),
  createCase: (p: { subject: SubjectProfile; receivedOn: string; regime?: 'EU' | 'UK' }) => call<Case>('createCase', p),
  getCase: (caseId: string) => call<CaseDetail>('getCase', { caseId }),
  setSubject: (caseId: string, subject: SubjectProfile) => call<Case>('setSubject', { caseId, subject }),
  addKnownPeople: (caseId: string, names: string[]) => call<{ added: string[]; people: string[] }>('addKnownPeople', { caseId, names }),
  setPause: (caseId: string, pauses: Pause[]) => call<Case>('setPause', { caseId, pauses }),
  setExtended: (caseId: string, extended: boolean) => call<Case>('setExtended', { caseId, extended }),
  closeCase: (caseId: string) => call<CloseResult>('closeCase', { caseId }),
  setPolicy: (caseId: string, discloseStaffNames: boolean) => call<Case>('setPolicy', { caseId, discloseStaffNames }),

  runSearch: (caseId: string, cursor?: string) => call<SearchProgress>('runSearch', { caseId, ...(cursor ? { cursor } : {}) }),
  listSearchRuns: (caseId: string) => call<SearchRun[]>('listSearchRuns', { caseId }),

  listItems: (caseId: string) => call<ItemSummary[]>('listItems', { caseId }),
  getItemView: (caseId: string, contentId: string) => call<ItemViewResult>('getItemView', { caseId, contentId }),
  decide: (caseId: string, contentId: string, decision: Decision, reason?: string, requesterReason?: string) =>
    call<unknown>('decide', { caseId, contentId, decision, ...(reason !== undefined ? { reason } : {}), ...(requesterReason ? { requesterReason } : {}) }),
  confirmSubject: (caseId: string, contentId: string) => call<unknown>('confirmSubject', { caseId, contentId }),
  setOverride: (caseId: string, contentId: string, start: number, end: number, action: 'redact' | 'reveal' | 'clear') =>
    call<unknown>('setOverride', { caseId, contentId, start, end, action }),

  listProposals: (caseId: string) => call<Proposal[]>('listProposals', { caseId }),
  resolveProposal: (caseId: string, proposalId: string, accept: boolean) =>
    call<{ search?: SearchProgress }>('resolveProposal', { caseId, proposalId, accept }),

  listHoldEvents: (caseId: string) => call<HoldEvent[]>('listHoldEvents', { caseId }),
  checkDriftPage: (caseId: string, cursor?: string) => call<DriftPage>('checkDriftPage', { caseId, ...(cursor ? { cursor } : {}) }),

  getPackStatus: (caseId: string) => call<PackStatus>('getPackStatus', { caseId }),
  listSpaces: () => call<{ key: string; name: string }[]>('listSpaces'),
  buildPack: (caseId: string, opts: { cursor?: string; spaceKey?: string }) => call<PackResult>('buildPack', { caseId, ...opts }),
};

/** Rovo agent (manifest key `disclosure-assistant`). */
export const AGENT = { key: 'disclosure-assistant', name: 'Disclosure Assistant' };

/** Whether Rovo can be opened here. Any failure means "no": the Ask Rovo buttons are then hidden. */
export async function rovoAvailable(): Promise<boolean> {
  try { return await rovo.isEnabled(); } catch { return false; }
}
export const openRovo = (prompt: string) => rovo.open({ type: 'forge', agentKey: AGENT.key, agentName: AGENT.name, prompt });

/** Opens a Confluence URL (absolute, or site-relative such as /wiki/...) in a new tab. */
export const openUrl = (url: string) => router.open(url);
export { contentUrl } from './lib/links';
