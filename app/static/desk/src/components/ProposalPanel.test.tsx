import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
vi.mock('@forge/bridge', () => ({ invoke: vi.fn(), router: { open: vi.fn() }, rovo: { isEnabled: vi.fn(async () => false), open: vi.fn() } }));
import { ProposalPanel, QUOTE_MAX } from './ProposalPanel';
import type { Proposal } from '../lib/types';

afterEach(cleanup);

const base = { caseId: 'c1', at: '2026-12-15T10:00:00.000Z', byAccountId: 'u1', status: 'pending' as const };
const props = (proposals: Proposal[]) => ({
  caseId: 'c1', open: true, active: false, onToggle: () => undefined, proposals, items: [], focusedId: undefined,
  onFocus: () => undefined, onSelectItem: () => undefined, onResolve: () => undefined, onPoll: async () => undefined, busy: false,
});

describe('ProposalPanel', () => {
  it('renders quotes and rationales as plain text, never as HTML', () => {
    const p: Proposal = { ...base, id: 'p1', kind: 'not-subject', itemId: '10', payload: { quote: '<img src=x onerror=alert(1)> Jordan Lee', rationale: '<b>bold</b> claim' } };
    const { container } = render(<ProposalPanel {...props([p])} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('blockquote b')).toBeNull();
    expect(container.querySelector('blockquote')!.textContent).toBe('<img src=x onerror=alert(1)> Jordan Lee');
    expect(container.textContent).toContain('<b>bold</b> claim');
  });

  it('labels the quote as evidence and clips an over-long one', () => {
    const p: Proposal = { ...base, id: 'p2', kind: 'exemption', itemId: '10', payload: { exemptionType: 'legal privilege', quote: 'q'.repeat(QUOTE_MAX + 50), rationale: 'r' } };
    const { container, getByLabelText } = render(<ProposalPanel {...props([p])} />);
    expect(getByLabelText('Quoted evidence')).toBeTruthy();
    expect(container.querySelector('blockquote')!.textContent).toBe(`${'q'.repeat(QUOTE_MAX)}…`);
  });

  it('shows why evidence is hidden and disables Accept for an item the reader cannot see', () => {
    const hidden: Proposal = { ...base, id: 'p3', kind: 'exemption', itemId: '10', payload: { exemptionType: 'legal privilege' }, evidenceHidden: 'Quote and reason hidden: this item is not visible to you in Confluence.' };
    const alias: Proposal = { ...base, id: 'p4', kind: 'alias', payload: { alias: 'JR' }, evidenceHidden: 'Reason hidden: it may quote pages you cannot read. Only the person who asked Rovo sees it.' };
    const { getAllByRole, container } = render(<ProposalPanel {...props([hidden, alias])} />);
    expect(container.textContent).toContain('not visible to you');
    expect(container.querySelector('blockquote')).toBeNull();
    const accepts = getAllByRole('button', { name: /^Accept/ });
    expect((accepts[0] as HTMLButtonElement).disabled).toBe(true);
    expect((accepts[1] as HTMLButtonElement).disabled).toBe(false);
  });
});
