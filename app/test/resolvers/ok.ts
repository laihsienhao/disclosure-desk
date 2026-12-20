import type { GuardRefusal } from '../../src/guarded';

/** True for a guard refusal `{ error: { code, message } }` (test helper; the Desk has its own unwrapResult). */
function isGuardRefusal(v: unknown): v is GuardRefusal {
  if (typeof v !== 'object' || v === null || !('error' in v)) return false;
  const e = (v as { error: unknown }).error;
  return typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string';
}

/** Unwraps a guarded resolver result in tests: a guard refusal fails the test. */
export async function ok<T>(p: Promise<T>): Promise<Exclude<T, GuardRefusal>> {
  const r = await p;
  if (isGuardRefusal(r)) throw new Error(`guard refused: ${r.error.code}`);
  return r as Exclude<T, GuardRefusal>;
}

type Strict<H> = { [K in keyof H]: H[K] extends (req: infer Q) => Promise<infer R> ? (req: Q) => Promise<Exclude<R, GuardRefusal>> : H[K] };
/** The handlers with every guard refusal turned into a thrown Error, for tests that use the results. */
export function strict<H extends Record<string, unknown>>(raw: H): Strict<H> {
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(raw)) out[k] = (req: unknown) => ok((f as (r: unknown) => Promise<unknown>)(req));
  return out as Strict<H>;
}
