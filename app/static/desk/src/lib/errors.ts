/** Forge prefixes resolver errors with this when they reach the browser. */
const FORGE_PREFIX = /^(?:Error:\s*)?There was an error invoking the function\s*-\s*/i;

/** The message to show the user (display only: the Desk never branches on message text). */
export function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  const msg = raw.replace(FORGE_PREFIX, '').trim();
  return msg || 'Something went wrong (unknown error). Try again.';
}

/** The guard's refusal codes (app/src/authz.ts GuardCode). */
export type GuardCode = 'NO_CASE_TEAM_GROUP' | 'NOT_A_MEMBER' | 'AUTH_UNVERIFIED';

/** A typed refusal from a guarded resolver, thrown by unwrapResult so call sites stay simple. */
export class DeskError extends Error {
  constructor(readonly code: GuardCode, message: string) { super(message); this.name = 'DeskError'; }
}

/** Guarded resolvers return `{error:{code,message}}` instead of throwing when the guard refuses (app/src/guarded.ts). */
export function unwrapResult<T>(r: T): T {
  if (typeof r === 'object' && r !== null && 'error' in r) {
    const e = (r as { error: unknown }).error;
    if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') {
      const { code, message } = e as { code: GuardCode; message?: string };
      throw new DeskError(code, typeof message === 'string' && message ? message : `Not authorised (${code}).`);
    }
  }
  return r;
}

export const guardCode = (e: unknown): GuardCode | undefined => (e instanceof DeskError ? e.code : undefined);
