import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

const open = vi.fn(async () => undefined);
vi.mock('@forge/bridge', () => ({ invoke: vi.fn(), router: { open: vi.fn() }, rovo: { isEnabled: vi.fn(async () => true), open: (...a: unknown[]) => open(...(a as [])) } }));

import { AskRovo, ROVO_OPENING_MS } from './AskRovo';
import { ReportContext, RovoContext } from './common';

const renderButton = (report = vi.fn(), disable = vi.fn()) =>
  render(
    <ReportContext.Provider value={report}>
      <RovoContext.Provider value={{ available: true, disable }}>
        <AskRovo caseId="C1" task="widen the search." label="Ask Rovo to find aliases" />
      </RovoContext.Provider>
    </ReportContext.Provider>,
  );
const button = () => screen.getByRole('button') as HTMLButtonElement;

beforeEach(() => { vi.useFakeTimers(); open.mockReset(); open.mockImplementation(async () => undefined); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('AskRovo', () => {
  it('shows "Opening Rovo…" and stays disabled for 10 seconds after a click, so a second click opens no second chat', async () => {
    renderButton();
    fireEvent.click(button());
    await act(async () => { await Promise.resolve(); });
    expect(open).toHaveBeenCalledTimes(1);
    expect(button().textContent).toBe('Opening Rovo…');
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    await act(async () => { await Promise.resolve(); });
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(ROVO_OPENING_MS - 1); });
    expect(button().textContent).toBe('Opening Rovo…');
    expect(button().disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(button().textContent).toBe('Ask Rovo to find aliases');
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await act(async () => { await Promise.resolve(); });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('clears its timer when it unmounts', async () => {
    const { unmount } = renderButton();
    fireEvent.click(button());
    await act(async () => { await Promise.resolve(); });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a failed open is reported at once, ends the loading state and hides the Rovo buttons', async () => {
    open.mockImplementation(async () => { throw new Error('Rovo is off'); });
    const report = vi.fn();
    const disable = vi.fn();
    renderButton(report, disable);
    fireEvent.click(button());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(report).toHaveBeenCalledWith(expect.any(Error), 'Rovo could not be opened');
    expect(disable).toHaveBeenCalled();
    expect(button().textContent).toBe('Ask Rovo to find aliases');
    expect(vi.getTimerCount()).toBe(0);
  });
});
