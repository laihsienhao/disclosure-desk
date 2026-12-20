import { describe, it, expect } from 'vitest';
import { errorMessage, DeskError, unwrapResult } from './errors';

describe('resolver error handling', () => {
  it('strips the Forge invoke prefix and keeps the resolver message (display only)', () => {
    expect(errorMessage(new Error('There was an error invoking the function - Case not found.'))).toBe('Case not found.');
    expect(errorMessage(new Error('Case not found.'))).toBe('Case not found.');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(undefined)).toMatch(/unknown error/i);
  });

  it('unwrapResult turns a typed guard refusal into a DeskError carrying its code; other results pass through', () => {
    const e = (() => { try { unwrapResult({ error: { code: 'NO_CASE_TEAM_GROUP', message: 'Not authorised: no case team group is configured.' } }); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(DeskError);
    expect((e as DeskError).code).toBe('NO_CASE_TEAM_GROUP');
    expect(errorMessage(e)).toBe('Not authorised: no case team group is configured.');
    expect(unwrapResult([1, 2])).toEqual([1, 2]);
    expect(unwrapResult({ done: false, blocked: { blockers: ['x'] } })).toEqual({ done: false, blocked: { blockers: ['x'] } });
    expect(unwrapResult({ textError: 'x', error: 'not a refusal' })).toEqual({ textError: 'x', error: 'not a refusal' });
    expect(unwrapResult(undefined)).toBeUndefined();
  });
});
