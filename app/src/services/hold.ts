import { ConfluenceError, ShapeError, type ConfluenceApi, type ContentRef } from '../confluenceApi';
import type { KvsLike } from '../store/kvs';
import type { Case, HoldEvent, Item } from '../store/types';
import { getCase } from '../store/cases';
import { getItem, listItems, patchItemHold } from '../store/items';
import { addHoldEvent, deleteHoldEvent, getHoldEvent, listHoldEvents, listHoldEventsFor } from '../store/holdEvents';
import { loadSnapshotKeys, saveSnapshot } from '../store/snapshots';
import { markPackStale } from '../store/stale';
import { idxKey, idxPrefix } from '../store/keys';

/**
 * The DSAR hold. Once an item is in an open case it is pinned to its request-time
 * version; when that content is edited, trashed or deleted, the hold records an event, copies the
 * pinned version's ADF into KVS (once) and flags a built pack as stale. Ground: UK DPA 2018 s.173
 * makes it an offence to alter data to prevent its disclosure.
 *
 * Two entry points share the same per-item logic:
 *  - onContentEvent: Confluence content triggers (asApp, no user). Events can arrive late, twice, or
 *    out of order (v3 before v2), and the payload has no "from" version.
 *  - checkDrift / checkDriftPage: the safety net, run on Desk load and at pack build.
 *    It compares each item's current version with its pinned one, so an event missed
 *    during the post-install warm-up, or lost for any reason, still becomes a hold event.
 *
 * Concurrency (no locks: @forge/kvs transactions can only condition on custom entities, not on
 * plain keys, so a compare-and-swap is not available). Writes are made idempotent or commutative:
 *  - Hold event ids are deterministic per (contentId, toVersion, source): `<cid>-v<n>-edited`,
 *    `<cid>-v<n>-detected`, `<cid>-trashed-<n>`, `<cid>-deleted`, `<cid>-gone-detected`. A duplicate
 *    delivery hits the same key and is skipped; two racing deliveries write the same record.
 *  - A trigger event supersedes the safety net's record of the same change: the trigger writes its
 *    event and then deletes the `-detected` twin; the safety net writes its `-detected` event and
 *    then re-reads the trigger's key, deleting its own if the trigger got there. Every interleaving
 *    ends with only the trigger's event.
 *  - Snapshot chunks have deterministic keys and the pinned version's text never changes, so two
 *    writers write identical values.
 *  - Item fields are split by owner: the hold writes only `snapshotKeys` / `unavailable` through
 *    patchItemHold (fresh read, one set), and saveItem (reviewers, search repairs) never lets a
 *    stale copy remove a snapshot. The one remaining race (a reviewer's get/set straddling the
 *    hold's set) can drop `snapshotKeys`. Every snapshot ends with a completion marker, so
 *    ensureSnapshot first recovers the pointer from the stored chunks and fetches only when there
 *    is no complete snapshot; this works even after the page was purged.
 *  - Pack staleness is a separate `stale:` key per mark (store/stale.ts): one set, no case rewrite.
 *
 * Who may persist "gone": Confluence answers 404 both for deleted content and for content the
 * reader may not see. So a 404 seen by a USER reader (Desk load, pack build) persists nothing: it
 * is returned as `notVisible` for that reader only. A persisted `gone` / `unavailable` comes only
 * from a trigger, or from a drift check run with `reader: 'app'` that positively READS the content as trashed (an app 404 is persisted nowhere either: restricted-from-the-app looks the same).
 */

export interface HoldDeps { kvs: KvsLike; api: ConfluenceApi; now?: () => string }

/** A content trigger reduced to what the hold needs. `at` is the event time (eventCreatedDate). */
export interface ContentEvent { contentId: string; kind: 'edited' | 'trashed' | 'deleted'; newVersion?: number; actorAccountId?: string; at?: string }

/** Items checked per checkDriftPage call (each costs one or two Confluence reads). */
/**
 * A hold event that says the content no longer exists in Confluence, independent of who reads:
 * a trigger's trashed/deleted, or a drift check's detected-on-load with `gone` (only a trigger or app read persists 'missing'
 * only from an app-level check). Review and the pack use it to decide whether a snapshot may be served
 * when the reader's access probe returns 404.
 */
export function isGoneEvent(e: HoldEvent): boolean {
  return e.kind === 'trashed' || e.kind === 'deleted' || (e.kind === 'detected-on-load' && (e.gone === 'trashed' || e.gone === 'missing'));
}

export const DRIFT_PAGE_SIZE = 25;
const DRIFT_CONCURRENCY = 5;
const CONTENT_ID = /^\d+$/;

const nowOf = (deps: HoldDeps) => (deps.now ?? (() => new Date().toISOString()))();
const refOf = (i: Item): ContentRef => ({ contentId: i.contentId, type: i.type, ...(i.location ? { location: i.location } : {}) });

const versionEventId = (cid: string, v: number, source: 'edited' | 'detected') => `${cid}-v${v}-${source}`;
const trashedEventId = (cid: string, v?: number) => `${cid}-trashed-${v ?? 'x'}`;
const deletedEventId = (cid: string) => `${cid}-deleted`;
const goneDetectedId = (cid: string) => `${cid}-gone-detected`;

/** An event that records a new version (from a trigger or the safety net). */
const isVersionEvent = (e: HoldEvent) => (e.kind === 'edited' || e.kind === 'detected-on-load') && !e.gone && e.toVersion !== undefined;

/** "From" = the highest version already seen below `to`, else the pinned version. Order-independent enough: never > to. */
function lastSeenBelow(events: HoldEvent[], to: number, pinned: number): number {
  let from = pinned;
  for (const e of events) if (isVersionEvent(e) && e.toVersion! < to && e.toVersion! > from) from = e.toVersion!;
  return from;
}

/**
 * The note the pack shows as "request-time version unavailable: <reason>". Confluence answers 404
 * both for deleted content and for content the reader may not see, so a bare 404 is not called
 * "deleted"; only a delete event is (see ensureSnapshot).
 */
export const NOT_FOUND_REASON = 'not found (deleted, or not visible to the reader)';
export function unavailableReason(e: unknown): string {
  if (e instanceof ConfluenceError) return e.status === 404 ? NOT_FOUND_REASON : `could not be fetched (HTTP ${e.status})`;
  if (e instanceof ShapeError) return 'could not be fetched (unexpected response)';
  return 'could not be fetched';
}

/**
 * Makes sure the pinned version's ADF is held in snapshot chunks, once per item:
 *  1. the item already points at a snapshot → done;
 *  2. a complete stored snapshot exists (marker + chunks) → restore the pointer, no fetch;
 *  3. else fetch the pinned version and store it.
 * A failed fetch marks the item `unavailable` only when `persistFailure` (app reader); a user
 * reader's failure is returned, not stored. A later success clears `unavailable`.
 * KVS failures propagate (they are not "unavailable").
 */
async function ensureSnapshot(deps: HoldDeps, item: Item, opts: { contentDeleted: boolean; persistFailure: boolean }): Promise<{ ok: boolean; notFound?: boolean }> {
  const { kvs } = deps;
  if (item.snapshotKeys?.length) return { ok: true };
  if (item.pinnedVersion <= 0) return { ok: false }; // never pinned: nothing to preserve (already manual review)
  const stored = await loadSnapshotKeys(kvs, item.caseId, item.contentId, item.pinnedVersion);
  if (stored) return { ok: !!(await patchItemHold(kvs, item.caseId, item.contentId, { snapshotKeys: stored }))?.snapshotKeys?.length };
  let adf;
  try {
    adf = (await deps.api.getBody(refOf(item), item.pinnedVersion)).adf; // refuses a body at any other version
  } catch (e) {
    if (opts.persistFailure) await patchItemHold(kvs, item.caseId, item.contentId, { unavailable: opts.contentDeleted ? 'deleted' : unavailableReason(e) });
    return { ok: false, notFound: e instanceof ConfluenceError && e.status === 404 };
  }
  const keys = await saveSnapshot(kvs, item.caseId, item.contentId, adf, item.pinnedVersion);
  return { ok: !!(await patchItemHold(kvs, item.caseId, item.contentId, { snapshotKeys: keys }))?.snapshotKeys?.length };
}

// ---------- triggers ----------

async function applyEvent(caseId: string, evt: ContentEvent, deps: HoldDeps): Promise<void> {
  const { kvs } = deps;
  const c = await getCase(kvs, caseId);
  if (!c) { await kvs.delete(idxKey(evt.contentId, caseId)); return; } // stale index entry
  if (c.deleting || c.status === 'closed') return;
  const item = await getItem(kvs, caseId, evt.contentId);
  if (!item) return;
  const to = evt.newVersion;
  // An edit at or below the pin happened before the request (its event was just delivered late).
  if (evt.kind === 'edited' && to !== undefined && to <= item.pinnedVersion) return;

  const events = await listHoldEventsFor(kvs, caseId, item.contentId);
  let id: string | undefined;
  let fromVersion = item.pinnedVersion;
  if (evt.kind === 'edited') {
    // Without a version the edit cannot be keyed; snapshot anyway and let the safety net record it.
    if (to !== undefined) { id = versionEventId(item.contentId, to, 'edited'); fromVersion = lastSeenBelow(events, to, item.pinnedVersion); }
  } else id = evt.kind === 'trashed' ? trashedEventId(item.contentId, to) : deletedEventId(item.contentId);

  // Triggers read asApp, so their failures are the app's view and may be persisted.
  const snapshotted = (await ensureSnapshot(deps, item, { contentDeleted: evt.kind === 'deleted', persistFailure: true })).ok;
  if (id && !events.some((e) => e.id === id)) {
    await addHoldEvent(kvs, {
      id, caseId, contentId: item.contentId, fromVersion, ...(to !== undefined ? { toVersion: to } : {}),
      ...(evt.actorAccountId ? { actorAccountId: evt.actorAccountId } : {}),
      at: evt.at ?? nowOf(deps), kind: evt.kind, snapshotted,
    });
    await markPackStale(kvs, c.id, nowOf(deps));
  }
  // The trigger's record (it knows the actor) supersedes the safety net's record of the same change.
  if (evt.kind === 'edited' && to !== undefined) await deleteHoldEvent(kvs, caseId, versionEventId(item.contentId, to, 'detected'));
  else if (evt.kind !== 'edited') await deleteHoldEvent(kvs, caseId, goneDetectedId(item.contentId));
}

/**
 * Trigger entry point. Finds the cases holding the content through the content index (one prefix
 * query; content in no case costs nothing more), skips closed and deleting cases, and applies the
 * event to each. Idempotent per (contentId, toVersion, kind). Every case is attempted; the first
 * error is rethrown afterwards so it reaches the logs (the safety net retries the work).
 */
export async function onContentEvent(evt: ContentEvent, deps: HoldDeps): Promise<void> {
  if (!CONTENT_ID.test(evt.contentId)) return;
  const prefix = idxPrefix(evt.contentId);
  const caseIds = [...new Set((await deps.kvs.listByPrefix<unknown>(prefix)).map((r) => r.key.slice(prefix.length)))];
  let failure: unknown;
  for (const caseId of caseIds) {
    try { await applyEvent(caseId, evt, deps); } catch (e) { failure ??= e; }
  }
  if (failure !== undefined) throw failure;
}

// ---------- safety net ----------

/** Who performs the drift check's reads: 'user' (resolvers: Desk load, pack build) or 'app' (scheduled job). */
export type DriftReader = 'user' | 'app';

async function driftItem(c: Case, item: Item, events: HoldEvent[], deps: HoldDeps, reader: DriftReader): Promise<{ events: HoldEvent[]; notVisible: boolean; appUnreadable?: boolean }> {
  const { kvs, api } = deps;
  const none = { events: [] as HoldEvent[], notVisible: false };
  if (item.pinnedVersion <= 0) return none;
  let current: { version: number; status?: string } | undefined;
  try {
    const b = await api.getBody(refOf(item));
    current = { version: b.version, ...(b.status ? { status: b.status } : {}) };
  } catch (e) {
    // Anything but 404 (403, transient, odd shape): cannot tell, try next time.
    if (!(e instanceof ConfluenceError && e.status === 404)) return none;
    // 404: trashed, purged, or not visible to this reader; Confluence does not say which. Nobody's
    // 404 is persisted, because a page restricted from the app answers the app the same way. A user's
    // 404 is reported (notVisible); the app's is only counted (appUnreadable). 'missing' comes from triggers.
    if (reader === 'user') return { events: [], notVisible: true };
    return { events: [], notVisible: false, appUnreadable: true };
  }
  const gone = current === undefined ? 'missing' : current.status === 'trashed' ? 'trashed' : undefined;
  const moved = current !== undefined && current.version > item.pinnedVersion;
  if (!events.length && !moved && !gone) return none; // unchanged: stays a pointer, nothing copied

  const snap = await ensureSnapshot(deps, item, { contentDeleted: false, persistFailure: reader === 'app' });
  const snapshotted = snap.ok;
  const at = nowOf(deps);
  const out: HoldEvent[] = [];
  if (moved && !events.some((e) => isVersionEvent(e) && e.toVersion! >= current!.version)) {
    const v = current!.version;
    const ev = await addHoldEvent(kvs, {
      id: versionEventId(item.contentId, v, 'detected'), caseId: c.id, contentId: item.contentId,
      fromVersion: lastSeenBelow(events, v, item.pinnedVersion), toVersion: v, at, kind: 'detected-on-load', snapshotted,
    });
    if (await getHoldEvent(kvs, c.id, versionEventId(item.contentId, v, 'edited'))) await deleteHoldEvent(kvs, c.id, ev.id); // trigger won the race
    else out.push(ev);
  }
  if (gone && !events.some(isGoneEvent)) {
    const ev = await addHoldEvent(kvs, {
      id: goneDetectedId(item.contentId), caseId: c.id, contentId: item.contentId, fromVersion: item.pinnedVersion,
      ...(current ? { toVersion: current.version } : {}), at, kind: 'detected-on-load', gone, snapshotted,
    });
    if ((await listHoldEventsFor(kvs, c.id, item.contentId)).some((e) => e.kind === 'trashed' || e.kind === 'deleted')) await deleteHoldEvent(kvs, c.id, ev.id);
    else out.push(ev);
  }
  return { events: out, notVisible: reader === 'user' && !!snap.notFound };
}

export interface DriftPage {
  /** Hold events this call created (persisted). */
  events: HoldEvent[];
  /** Set while items remain: pass it back as `cursor`. */
  next?: string;
  /**
   * User reader only, never persisted: content ids whose current or pinned version returned 404 to
   * THIS reader (deleted, or not visible to them). The Desk shows them as "not visible to you".
   */
  notVisible: string[];
  /** App reader only: how many items the app got a 404 for. Nothing is persisted for them. */
  appUnreadable?: number;
}

/**
 * Safety net, one bounded page: checks up to `max` items (ordered by content id) after `cursor`.
 * Resolvers (Desk load) should loop on `next` across calls so each call stays inside the time
 * limit. Read failures never throw. Closed and deleting cases: no-op.
 * `reader` says whose view `deps.api` gives (default 'user', the safe choice): only an 'app'
 * reader may persist a 'missing' event or `item.unavailable`. Resolvers pass the asUser API
 * with reader 'user'; the scheduled job passes the asApp API with reader 'app'.
 */
export async function checkDriftPage(caseId: string, deps: HoldDeps, opts: { cursor?: string; max?: number; reader?: DriftReader } = {}): Promise<DriftPage> {
  const { kvs } = deps;
  const reader = opts.reader ?? 'user';
  const c = await getCase(kvs, caseId);
  if (!c) throw new Error(`case not found: ${caseId}`);
  if (c.deleting || c.status === 'closed') return { events: [], notVisible: [] };
  const max = Math.max(1, Math.floor(opts.max ?? DRIFT_PAGE_SIZE));
  const sorted = (await listItems(kvs, caseId)).sort((a, b) => (a.contentId < b.contentId ? -1 : a.contentId > b.contentId ? 1 : 0));
  const remaining = opts.cursor === undefined ? sorted : sorted.filter((i) => i.contentId > opts.cursor!);
  const page = remaining.slice(0, max);
  const byContent = new Map<string, HoldEvent[]>();
  for (const e of await listHoldEvents(kvs, caseId)) byContent.set(e.contentId, [...(byContent.get(e.contentId) ?? []), e]);
  const created: HoldEvent[] = [];
  const notVisible: string[] = [];
  let appUnreadable = 0;
  for (let i = 0; i < page.length; i += DRIFT_CONCURRENCY) {
    const batch = page.slice(i, i + DRIFT_CONCURRENCY);
    const results = await Promise.all(batch.map((it) => driftItem(c, it, byContent.get(it.contentId) ?? [], deps, reader)));
    results.forEach((r, j) => { created.push(...r.events); if (r.appUnreadable) appUnreadable++; if (r.notVisible) notVisible.push(batch[j]!.contentId); });
  }
  if (created.length) await markPackStale(kvs, c.id, nowOf(deps));
  const last = page[page.length - 1];
  return { events: created, notVisible, ...(appUnreadable ? { appUnreadable } : {}), ...(remaining.length > max && last ? { next: last.contentId } : {}) };
}

/**
 * Safety net over every item of the case (pack build; small cases). Returns the hold events created.
 * Use checkDriftPage when the caller needs `notVisible` or must stay inside a time limit.
 */
export async function checkDrift(caseId: string, deps: HoldDeps, opts: { reader?: DriftReader } = {}): Promise<HoldEvent[]> {
  const out: HoldEvent[] = [];
  let cursor: string | undefined;
  do {
    const p = await checkDriftPage(caseId, deps, { ...opts, ...(cursor === undefined ? {} : { cursor }) });
    out.push(...p.events);
    cursor = p.next;
  } while (cursor !== undefined);
  return out;
}

// ---------- trigger payload ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const EVENT = /^avi:confluence:(updated|trashed|deleted):(page|blogpost|comment)$/;
const KIND = { updated: 'edited', trashed: 'trashed', deleted: 'deleted' } as const;

/**
 * Reads a Confluence content trigger payload (shape checked against live events):
 * `eventType`, `content.id` (string), `content.version.number` (the NEW version), actor
 * `atlassianId` (= `content.version.by.accountId`), time `eventCreatedDate`. Anything else: undefined.
 */
export function parseContentEvent(payload: unknown): ContentEvent | undefined {
  if (!isObj(payload) || !isObj(payload.content)) return undefined;
  const m = EVENT.exec(str(payload.eventType) ?? '');
  const id = payload.content.id;
  if (!m || typeof id !== 'string' || !CONTENT_ID.test(id)) return undefined;
  const version = isObj(payload.content.version) ? payload.content.version : undefined;
  const n = version?.number;
  const actor = str(payload.atlassianId) ?? (version && isObj(version.by) ? str(version.by.accountId) : undefined);
  const at = str(payload.eventCreatedDate);
  return {
    contentId: id,
    kind: KIND[m[1] as keyof typeof KIND],
    ...(typeof n === 'number' && Number.isInteger(n) && n > 0 ? { newVersion: n } : {}),
    ...(actor ? { actorAccountId: actor } : {}),
    ...(at && !Number.isNaN(Date.parse(at)) ? { at } : {}),
  };
}
