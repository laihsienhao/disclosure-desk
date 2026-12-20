import type { AdfNode } from './engine/types';
import type { Item } from './store/types';

/** A person attached to a search hit (creator, last editor). Used only to build known people. */
export interface HitPerson { accountId?: string; displayName: string }

/** One search hit, reduced to what the search service needs. Pointers and metadata only. */
export interface SearchHit {
  contentId: string;
  type: Item['type'];
  spaceKey: string;
  title: string;
  /** Comments only: footer or inline. */
  location?: 'footer' | 'inline';
  /** Comments only: the parent page or blog post id, parsed from `_expandable.container`. */
  parentId?: string;
  /** Current version number, if the hit carried one. */
  version?: number;
  /** ISO timestamp the content was created, if the hit carried one. */
  createdAt?: string;
  people?: HitPerson[];
}

/** Which content to read: comments also need their location, because footer and inline comments use different endpoints. */
export interface ContentRef { contentId: string; type: Item['type']; location?: 'footer' | 'inline' }

/** The response did not have the shape we verified (or, for inline comments, expect). Never guess. */
export class ShapeError extends Error {
  constructor(message: string) { super(message); this.name = 'ShapeError'; }
}
/** A Confluence call returned a non-2xx status. */
export class ConfluenceError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'ConfluenceError'; }
}

/**
 * Everything the services need from Confluence. Production: `src/confluenceForge.ts`
 * (content reads asUser, the all-spaces list asApp). Tests: an in-memory fake.
 */
export interface ConfluenceApi {
  /** One page of results. `next` is an opaque cursor; follow it until absent, even after an empty page. */
  search(cql: string, cursor?: string): Promise<{ results: SearchHit[]; next?: string }>;
  /** ADF at `version` (current when omitted). `status` (e.g. 'current', 'trashed') and `when` (the version's ISO creation time) when the response carried them. */
  getBody(ref: ContentRef, version?: number): Promise<{ adf: AdfNode; version: number; status?: string; when?: string }>;
  /** Every version with its ISO creation time, any order. */
  versionsAt(ref: ContentRef): Promise<{ number: number; when: string }[]>;
  /** Cheap access probe as the calling user: one limit=1 request. 'notFound' = 404, 'forbidden' = 401/403; any other failure throws. */
  canRead(ref: ContentRef): Promise<'ok' | 'notFound' | 'forbidden'>;
  /** Space keys the calling user can see. */
  listSpacesAsUser(): Promise<string[]>;
  /** Spaces the caller can see, with their names, for space pickers. */
  listSpaceOptionsAsUser?(): Promise<SpaceOption[]>;
  /** Space keys the app can see (coverage baseline). */
  listSpacesAsApp(): Promise<string[]>;
}

/** deletePage: the page was trashed, but the purge call failed (it is still in the space trash). */
export class PurgeFailed extends ConfluenceError {
  constructor(readonly pageId: string, status: number) { super(status, `page ${pageId} was trashed but not purged (HTTP ${status})`); this.name = 'PurgeFailed'; }
}

/** A space as a picker shows it. */
export interface SpaceOption { key: string; name: string }

/** Who a restriction operation allows: account ids and group ids. */
export interface RestrictionSet { userIds: string[]; groupIds: string[] }

/** A Confluence page as the pack writer sees it. `url` = absolute web link, `base` = the wiki base (`https://<site>/wiki`), when the response carried `_links`. */
export interface PageInfo { id: string; title: string; version: number; url?: string; base?: string }

/**
 * Page writes for the disclosure pack (endpoints checked against a live Confluence site).
 * Every call runs asUser, as the person who clicks "Build pack": no asApp content writes.
 */
export interface ConfluenceWriteApi extends ConfluenceApi {
  /** The space's id (v2) for a key, or undefined if the user cannot see it. `base` = the wiki base URL. */
  getSpace(spaceKey: string): Promise<{ id: string; base?: string } | undefined>;
  /** The id of the current page with exactly this title in the space, if any. */
  findPage(spaceId: string, title: string): Promise<string | undefined>;
  /** Current version and title of a page. A missing page throws ConfluenceError(404). */
  getPage(id: string): Promise<PageInfo>;
  /** POST /wiki/api/v2/pages (status current, ADF body). */
  createPage(p: { spaceId: string; title: string; parentId?: string; adf: AdfNode }): Promise<PageInfo>;
  /** PUT /wiki/api/v2/pages/{id}: `version` must be the current number + 1 and `title` the page's title. */
  updatePage(p: { id: string; title: string; version: number; adf: AdfNode }): Promise<PageInfo>;
  /** PUT /wiki/rest/api/content/{id}/restriction: read AND update limited to these users and groups (by id). The caller must be in `userIds`. */
  setRestrictions(id: string, r: RestrictionSet): Promise<void>;
  /** GET /wiki/rest/api/content/{id}/restriction/byOperation: who the read and update restrictions allow. An unexpected shape throws. */
  getRestrictions(id: string): Promise<{ read: RestrictionSet; update: RestrictionSet }>;
  /** The person's public display name (GET /wiki/rest/api/user), or undefined if it cannot be read. Used for plain-text names in the pack, never mentions. */
  userName?(accountId: string): Promise<string | undefined>;
  /** Trash, then purge: DELETE /wiki/api/v2/pages/{id}, then the same with ?purge=true. A failed purge throws PurgeFailed. */
  deletePage(id: string): Promise<void>;
}
