import { requireCaseTeam, NotAuthorized, type AuthzDeps, type GuardCode } from './authz';
import type { KvsLike } from './store/kvs';
import { getSettings } from './store/settings';

/**
 * What a guarded RESOLVER returns when the guard refuses, instead of throwing: the Desk branches on
 * `code` (empty state, retry), which a thrown error cannot carry reliably through Forge invoke.
 * The handler never runs. Errors thrown by the handler itself still reject. Rovo actions still throw.
 */
export interface GuardRefusal { error: { code: GuardCode; message: string } }

export interface GuardDeps { kvs: KvsLike; isGroupMember: AuthzDeps['isGroupMember'] }

/**
 * Structural enforcement: every resolver, Rovo action and MCP handler is exported through one
 * of these wrappers, so the handler cannot run before requireCaseTeam passes. Settings are
 * loaded fresh on every call. A refusal throws NotAuthorized, whose message carries no data.
 */
export function makeGuards(deps: GuardDeps) {
  async function check(accountId: unknown): Promise<void> {
    let settings;
    try { settings = await getSettings(deps.kvs); } catch { throw new NotAuthorized('Not authorised: settings could not be loaded.', 'AUTH_UNVERIFIED'); }
    await requireCaseTeam(typeof accountId === 'string' ? accountId : undefined, { settings, isGroupMember: deps.isGroupMember });
  }
  return {
    /** Forge resolver handler `(req) => ...`; identity is `req.context.accountId`. */
    guardedResolver<Req extends { context?: { accountId?: string } }, R>(handler: (req: Req) => Promise<R> | R) {
      return async (req: Req): Promise<R | GuardRefusal> => {
        try { await check(req?.context?.accountId); } catch (e) {
          if (e instanceof NotAuthorized) return { error: { code: e.code, message: e.message } };
          return { error: { code: 'AUTH_UNVERIFIED', message: 'Not authorised: access could not be verified.' } };
        }
        return handler(req);
      };
    },
    /** Rovo action handler `(payload, requestContext)`; identity is `requestContext.principal.accountId` only, never the payload. */
    guardedAction<P, R>(handler: (payload: P, requestContext: { principal?: { accountId?: string } }) => Promise<R> | R) {
      return async (payload: P, requestContext: { principal?: { accountId?: string } }): Promise<R> => {
        await check(requestContext?.principal?.accountId);
        return handler(payload, requestContext);
      };
    },
  };
}
export { NotAuthorized };
