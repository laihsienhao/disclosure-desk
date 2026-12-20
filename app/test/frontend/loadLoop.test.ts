import { describe, it, expect } from 'vitest';
import { newLoop, step, MAX_CALLS } from '../../src/frontend/loadLoop';

describe('Load sample loop stop rule', () => {
  it('stops after 2 consecutive calls with unchanged counts', () => {
    let s = newLoop();
    const p = { pagesDone: 3, commentsDone: 0 };
    let v = step(s, p); s = v.state; expect(v.stop).toBeUndefined();
    v = step(s, p); s = v.state; expect(v.stop).toBeUndefined();
    v = step(s, p); expect(v.stop).toMatch(/progress/);
  });
  it('keeps going while counts change, and caps the number of calls', () => {
    let s = newLoop(); let stop: string | undefined;
    for (let i = 1; i <= MAX_CALLS && !stop; i++) { const v = step(s, { pagesDone: i, commentsDone: 0 }); s = v.state; stop = v.stop; }
    expect(stop).toMatch(/too long/);
    expect(s.calls).toBe(MAX_CALLS);
  });
  it('busy results do not count as stalls', () => {
    let s = newLoop();
    for (let i = 0; i < 5; i++) { const v = step(s, { pagesDone: 0, commentsDone: 0, busy: true }); s = v.state; expect(v.stop).toBeUndefined(); }
  });
});
