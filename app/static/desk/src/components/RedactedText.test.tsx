import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { RedactedText } from './RedactedText';

afterEach(cleanup);
/** What a sighted reader sees: the text without the visually hidden labels. */
const visible = (el: Element) => { const c = el.cloneNode(true) as Element; c.querySelectorAll('.dd-sr').forEach((n) => n.remove()); return c.textContent; };

// "Jordan Rivers met Sam Patel (sam@example.com). Jordan?"
const text = 'Jordan Rivers met Sam Patel (sam@example.com). Jordan?';
const spans = [
  { start: 0, end: 13, type: 'subject' as const },
  { start: 18, end: 27, type: 'tp_name' as const },
  { start: 29, end: 44, type: 'tp_email' as const },
  { start: 47, end: 53, type: 'subject_ambiguous' as const },
];
const redact = [
  { start: 18, end: 27, type: 'tp_name' as const },
  { start: 29, end: 44, type: 'tp_email' as const },
];

describe('RedactedText', () => {
  it('renders subject spans as <mark data-kind="subject">', () => {
    const { container } = render(<RedactedText text={text} spans={spans} redact={redact} />);
    const marks = container.querySelectorAll('mark[data-kind="subject"]');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe('Jordan Rivers');
  });

  it('renders redacted spans as █████ with the label as aria-label, and never puts the original text in the DOM', () => {
    const { container } = render(<RedactedText text={text} spans={spans} redact={redact} />);
    const bars = [...container.querySelectorAll('[data-kind="redacted"]')];
    expect(bars.map((b) => b.textContent)).toEqual(['█████', '█████']);
    expect(bars.map((b) => b.getAttribute('aria-label'))).toEqual(['█████ [third party]', '█████ [contact details]']);
    expect(container.textContent).not.toContain('Sam Patel');
    expect(container.textContent).not.toContain('sam@example.com');
  });

  it('renders ambiguous spans with data-kind="ambiguous"', () => {
    const { container } = render(<RedactedText text={text} spans={spans} redact={redact} />);
    const amb = container.querySelectorAll('[data-kind="ambiguous"]');
    expect(amb).toHaveLength(1);
    expect(amb[0]!.textContent).toBe('Jordan');
  });

  it('keeps plain text between spans and offers a redacted span for selection', () => {
    const onSelect = vi.fn();
    const { container } = render(<RedactedText text={text} spans={spans} redact={redact} onSelect={onSelect} />);
    expect(visible(container)).toBe('Jordan Rivers met █████ (█████). Jordan?');
    fireEvent.click(container.querySelector('[data-kind="redacted"]')!);
    expect(onSelect).toHaveBeenCalledWith({ start: 18, end: 27 });
  });

  it('a revealed third-party span is shown and marked as visible third-party data', () => {
    const { container } = render(<RedactedText text={text} spans={spans} redact={[redact[1]!]} />);
    const tp = container.querySelectorAll('[data-kind="third-party"]');
    expect(tp[0]!.textContent).toBe('Sam Patel');
  });

  it('gives subject, ambiguous and shown third-party spans an accessible name, not just a colour', () => {
    const { container } = render(<RedactedText text={text} spans={spans} redact={[redact[1]!]} />);
    const label = (kind: string) => (container.querySelector(`[data-kind="${kind}"]`)!.previousElementSibling as HTMLElement | null);
    expect(label('subject')?.className).toBe('dd-sr');
    expect(label('subject')?.textContent).toMatch(/requester/i);
    expect(label('ambiguous')?.textContent).toMatch(/first name only/i);
    expect(label('third-party')?.textContent).toMatch(/another person/i);
  });
});
