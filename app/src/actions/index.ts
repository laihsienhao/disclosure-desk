import { guardedAction } from '../authzForge';
import { forgeKvs } from '../store/kvs';
import { forgeConfluence } from '../confluenceForge';
import { makeActions } from './actions';

/**
 * Rovo action handlers (manifest `action` modules). Every one comes from makeActions, so
 * every one is wrapped in guardedAction (identity: requestContext.principal.accountId). Content is
 * read asUser, as the caller.
 */
const a = makeActions({ guardedAction, kvs: forgeKvs, api: forgeConfluence });

export const getCaseBrief = a['get-case-brief'];
export const listAmbiguousHits = a['list-ambiguous-hits'];
export const listItemsForExemptionReview = a['list-items-for-exemption-review'];
export const listSubjectContext = a['list-subject-context'];
export const proposeAlias = a['propose-alias'];
export const proposeNotSubject = a['propose-not-subject'];
export const proposeExemption = a['propose-exemption'];
export const draftCoverLetter = a['draft-cover-letter'];
export const saveCoverLetterDraft = a['save-cover-letter-draft'];
