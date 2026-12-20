import { describe, it, expect } from 'vitest';
import { createSerialQueue } from './serialQueue';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('createSerialQueue', () => {
  it('runs calls one at a time, in the order they were queued', async () => {
    const q = createSerialQueue();
    const log: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const job = (name: string, ms: number) => q.run(async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end ${name}`);
      running--;
      return name;
    });
    const results = await Promise.all([job('a', 15), job('b', 1), job('c', 5)]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(maxRunning).toBe(1);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('a failed call rejects its own caller and does not stop the next one', async () => {
    const q = createSerialQueue();
    const first = q.run(async () => { throw new Error('boom'); });
    const second = q.run(async () => 2);
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe(2);
  });

  it('does not start a call until the previous one settles', async () => {
    const q = createSerialQueue();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let secondStarted = false;
    const a = q.run(() => gate);
    const b = q.run(async () => { secondStarted = true; });
    await tick(); await tick();
    expect(secondStarted).toBe(false);
    expect(q.pending()).toBe(2);
    release();
    await a; await b;
    expect(secondStarted).toBe(true);
    expect(q.pending()).toBe(0);
  });
});
