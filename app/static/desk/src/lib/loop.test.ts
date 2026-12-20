import { describe, it, expect } from 'vitest';
import { runCursorLoop } from './loop';

describe('runCursorLoop', () => {
  it('calls the step with each returned cursor until done, reporting progress', async () => {
    const seen: (string | undefined)[] = [];
    const progress: number[] = [];
    const out = await runCursorLoop(
      async (cursor) => {
        seen.push(cursor);
        const n = cursor ? Number(cursor) + 1 : 1;
        return n < 3 ? { done: false as const, cursor: String(n), n } : { done: true as const, n };
      },
      (p) => progress.push(p.n),
    );
    expect(seen).toEqual([undefined, '1', '2']);
    expect(progress).toEqual([1, 2, 3]);
    expect(out).toEqual({ done: true, n: 3 });
  });

  it('stops on a not-done result the caller marks terminal (a typed refusal such as blocked) and returns it', async () => {
    let calls = 0;
    const out = await runCursorLoop(async (c?: string) => { calls++; return c ? { done: false as const, blocked: { blockers: ['x'] } } : { done: false as const, cursor: 'c1' }; }, () => {},
      { isTerminal: (r) => 'blocked' in r });
    expect(out).toEqual({ done: false, blocked: { blockers: ['x'] } });
    expect(calls).toBe(2);
  });

  it('a not-done result with no cursor that is not terminal is malformed: an error, never a silent return', async () => {
    await expect(runCursorLoop(async () => ({ done: false as const, phase: 'query' }) as { done: false; cursor?: string }, () => {})).rejects.toThrow(/no cursor/i);
    await expect(runCursorLoop(async () => ({ done: false as const, other: 1 }) as { done: false; cursor?: string }, () => {}, { isTerminal: (r) => 'blocked' in r })).rejects.toThrow(/no cursor/i);
  });

  it('stops with an error after too many steps instead of looping forever', async () => {
    await expect(runCursorLoop(async () => ({ done: false as const, cursor: 'same' }), () => {}, { maxSteps: 5 })).rejects.toThrow(/too many/i);
  });

  it('can be cancelled between steps', async () => {
    let calls = 0;
    const ctl = { cancelled: false };
    const out = runCursorLoop(async () => { calls++; ctl.cancelled = true; return { done: false as const, cursor: 'x' }; }, () => {}, { signal: ctl });
    await expect(out).rejects.toThrow(/cancelled/i);
    expect(calls).toBe(1);
  });
});
