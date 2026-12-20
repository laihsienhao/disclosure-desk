import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { DueChip } from './DueChip';

afterEach(cleanup);
const tone = (c: HTMLElement) => c.querySelector('[data-tone]')!.getAttribute('data-tone');

describe('DueChip', () => {
  it('is green for more than 7 days', () => {
    const { container } = render(<DueChip dueOn="2027-01-20" today="2027-01-01" />);
    expect(tone(container)).toBe('green');
    expect(container.textContent).toMatch(/19 days/);
  });
  it('is amber for 7 days or fewer', () => {
    const { container } = render(<DueChip dueOn="2027-01-08" today="2027-01-01" />);
    expect(tone(container)).toBe('amber');
  });
  it('is red when overdue', () => {
    const { container } = render(<DueChip dueOn="2026-12-31" today="2027-01-01" />);
    expect(tone(container)).toBe('red');
    expect(container.textContent).toMatch(/Overdue 1 day/);
  });
  it('shows "Clock stopped" when dueOn is empty', () => {
    const { container } = render(<DueChip dueOn="" today="2027-01-01" />);
    expect(container.textContent).toMatch('Clock stopped');
  });
});
