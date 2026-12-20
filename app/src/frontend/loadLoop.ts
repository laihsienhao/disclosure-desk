/** Stop rule for the Load sample loop in settings.tsx: a call cap, and no progress on consecutive calls. */
export interface LoopProgress { pagesDone: number; commentsDone: number; busy?: boolean }
export interface LoopState { calls: number; stalls: number; busyWaits: number; lastKey?: string }
export const MAX_CALLS = 20;
export const MAX_STALLS = 2;
export const MAX_BUSY_WAITS = 30;

export const newLoop = (): LoopState => ({ calls: 0, stalls: 0, busyWaits: 0 });

/** Feed each not-done result; returns the new state and, when the loop must stop, a message for the admin. */
export function step(s: LoopState, r: LoopProgress): { state: LoopState; stop?: string } {
  const calls = s.calls + 1;
  if (r.busy) {
    const busyWaits = s.busyWaits + 1;
    const state = { ...s, calls, busyWaits };
    return busyWaits > MAX_BUSY_WAITS ? { state, stop: 'Another load is still running. Wait a minute, then press Load sample again.' } : { state };
  }
  const key = `${r.pagesDone}/${r.commentsDone}`;
  const stalls = key === s.lastKey ? s.stalls + 1 : 0;
  const state = { ...s, calls, stalls, lastKey: key };
  if (stalls >= MAX_STALLS) return { state, stop: 'Loading the sample stopped making progress. Press Load sample again to resume.' };
  if (calls >= MAX_CALLS) return { state, stop: 'Loading the sample is taking too long. Press Load sample again to resume.' };
  return { state };
}
