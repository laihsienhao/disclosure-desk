import api, { assumeTrustedRoute } from '@forge/api';
import { makeConfluenceApi, type Requester } from './confluence';
import type { ConfluenceApi, ConfluenceWriteApi } from './confluenceApi';

/**
 * Forge wiring (not unit tested; exercised on the demo site). confluence.ts validates numeric ids,
 * encodes the CQL and only follows same-API `next` links, so its paths are passed as trusted routes.
 * Content reads are asUser(); asApp() is used ONLY for the all-spaces list (coverage baseline).
 */
const headers = { Accept: 'application/json' };
const writeHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };
const asUser: Requester = (path, init) => api.asUser().requestConfluence(assumeTrustedRoute(path),
  init && init.method !== 'GET' ? { method: init.method, headers: writeHeaders, ...(init.body !== undefined ? { body: init.body } : {}) } : { headers });
/** asApp never writes: only the all-spaces list (resolvers) and trigger reads use it. */
const asApp: Requester = (path, init) => {
  if (init && init.method !== 'GET') throw new Error('asApp content writes are not allowed');
  return api.asApp().requestConfluence(assumeTrustedRoute(path), { headers });
};

/** Desk resolvers: all content reads and every pack write run asUser. */
export const forgeConfluence = (): ConfluenceWriteApi => makeConfluenceApi({ user: asUser, app: asApp });

/**
 * Triggers only: a product event runs with no user, so the hold reads content asApp() (allowed for
 * trigger handlers by the global constraints). Same verified endpoints and checks as forgeConfluence,
 * including getBody's refusal of a body whose version differs from the one asked for.
 */
export const forgeConfluenceAsApp = (): ConfluenceApi => makeConfluenceApi({ user: asApp, app: asApp });
