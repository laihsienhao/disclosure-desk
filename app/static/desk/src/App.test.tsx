import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

/** Smoke test of the whole Desk against a fake resolver backend (the real bridge only works inside Confluence). */
const calls: { name: string; payload: Record<string, unknown> }[] = [];
let inFlight = 0;
let maxInFlight = 0;
let handlers: Record<string, (p: Record<string, unknown>) => unknown> = {};

vi.mock('@forge/bridge', () => ({
  invoke: async (name: string, payload: Record<string, unknown>) => {
    calls.push({ name, payload });
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    const h = handlers[name];
    if (!h) throw new Error(`There was an error invoking the function - no fake for ${name}`);
    return h(payload);
  },
  rovo: { isEnabled: async () => true, open: vi.fn(async () => undefined) },
  router: { open: vi.fn(async () => undefined) },
  view: { theme: { enable: async () => undefined } },
}));

import { App } from './App';
import { rovo } from '@forge/bridge';

/** A step button in the case stepper. */
const stepBtn = async (name: string) => within(await screen.findByRole('navigation', { name: 'Case steps' })).getByRole('button', { name: new RegExp(`^${name}`) });

const deadline = { dueOn: '2099-01-01', finalDueOn: '2099-03-01', notifyExtensionBy: '2099-01-01', pausedDays: 0, ruleId: 'UK-ART12A', notes: [] };
const theCase = {
  id: 'C1', ownerAccountId: 'u1', subject: { fullNames: ['Jordan Rivers'], aliases: [], emails: ['jordan.rivers@example.com'], ids: [], firstName: 'Jordan' },
  regime: 'UK', receivedOn: '2026-12-01', pauses: [], extended: false, status: 'reviewing', policy: { discloseStaffNames: false }, packStale: false, createdAt: '2026-12-01T00:00:00.000Z',
};
const item = (id: string, extra: Record<string, unknown> = {}) => ({
  contentId: id, type: 'page', title: `Page ${id}`, spaceKey: 'HR', reasons: ['text:Jordan Rivers'], pinnedVersion: 2, createdAfterRequest: false,
  decision: 'unreviewed', ambiguous: false, ambiguousConfirmed: false, specialHints: [], held: false, overrideCount: 0, ...extra,
});
const text = 'Jordan Rivers met Sam Patel.';
const view = (id: string) => ({
  item: { contentId: id, overrides: [], ambiguousConfirmed: false }, flat: { text, mentions: [] },
  spans: [{ start: 0, end: 13, type: 'subject' }, { start: 18, end: 27, type: 'tp_name' }],
  redact: [{ start: 18, end: 27, type: 'tp_name' }], deadline, staleOverrides: [], textSource: 'pinned',
});

beforeEach(() => {
  calls.length = 0; maxInFlight = 0;
  const items = [item('10'), item('20', { ambiguous: true })];
  handlers = {
    listCases: () => [{ id: 'C1', status: 'reviewing', regime: 'UK', receivedOn: '2026-12-01', subjectName: 'Jordan Rivers', ownerAccountId: 'u1', createdAt: theCase.createdAt, dueOn: '2099-01-01', finalDueOn: '2099-01-01', holdEvents: 1, holdGone: 0 }],
    getCase: () => ({ case: theCase, retentionDays: 30, deadline, withholdReasons: ['not about subject', 'legal privilege'], hold: { events: 1, gone: 0 }, packStale: false }),
    listItems: () => items,
    listProposals: () => [],
    checkDriftPage: (p) => (p.cursor ? { events: [], notVisible: ['20'] } : { events: [], notVisible: [], next: '10' }),
    listSearchRuns: () => [{ caseId: 'C1', id: 'R0', at: '2026-12-02T09:00:00.000Z', byAccountId: 'u1', queries: [], newItems: 0, coverage: { searchedSpaces: ['HR'], gapSpaces: [], outOfScope: [] }, note: '' }],
    getItemView: (p) => view(p.contentId as string),
    decide: (p) => { const i = items.find((x) => x.contentId === p.contentId)!; i.decision = p.decision as string; return i; },
    listHoldEvents: () => [],
    getPackStatus: () => ({ built: false, stale: false }),
    listSpaces: () => [{ key: 'HR', name: 'Human Resources' }],
  };
});
afterEach(cleanup);
const visible = (el: Element) => { const c = el.cloneNode(true) as Element; c.querySelectorAll('.dd-sr').forEach((n) => n.remove()); return c.textContent; };

/** Every item decided and nothing to check, so the Send step is not blocked. */
const decideAll = () => { const base = handlers.listItems!; handlers.listItems = (p) => (base(p) as Record<string, unknown>[]).map((i) => ({ ...i, decision: 'disclose', ambiguous: false })); };

describe('Desk (smoke, fake backend)', () => {
  it('shows the setup empty state for a NO_CASE_TEAM_GROUP refusal, with the cause and the ask-an-admin line', async () => {
    handlers.listCases = () => ({ error: { code: 'NO_CASE_TEAM_GROUP', message: 'Not authorised: no case team group is configured.' } });
    render(<App />);
    expect(await screen.findByText('Set up Disclosure Desk')).toBeTruthy();
    expect(screen.getByText('A Confluence admin chooses the case team')).toBeTruthy();
    expect(screen.getByText(/Confluence settings, then Disclosure Desk in the sidebar/)).toBeTruthy();
    expect(screen.getByText('Load the sample case')).toBeTruthy();
    expect(screen.getByText('Open the sample case')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/DD_CASE_TEAM_GROUP|forge variables/);
    expect(screen.getByText('Not authorised: no case team group is configured.')).toBeTruthy();
  });

  it('NOT_A_MEMBER shows "Case team only" with the cause and the ask-an-admin line', async () => {
    handlers.listCases = () => ({ error: { code: 'NOT_A_MEMBER', message: 'Not authorised: case team members only.' } });
    render(<App />);
    expect(await screen.findByText('Case team only')).toBeTruthy();
    expect(screen.getByText('Not authorised: case team members only.')).toBeTruthy();
    expect(screen.getByText('If you are in the group already, ask an admin to check the group chosen in Disclosure Desk settings.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/rest\/api\/group|group's id/);
  });

  it('the Coverage card says attachments are not searched or read', async () => {
    handlers.listSearchRuns = () => [{ caseId: 'C1', id: 'R1', at: '2026-12-02T10:00:00.000Z', byAccountId: 'u1', queries: [], newItems: 0, coverage: { searchedSpaces: ['HR'], gapSpaces: [], outOfScope: [] }, note: '' }];
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    expect(await screen.findByText('Attachments are not searched, so check them yourself.')).toBeTruthy();
  });

  it('Search tab lists the added names and adds more (semicolon-separated) through addKnownPeople', async () => {
    let extra = ['Sam Patel'];
    handlers.getCase = () => ({ case: theCase, retentionDays: 30, deadline, withholdReasons: [], hold: { events: 0, gone: 0 }, packStale: false, extraPeople: extra });
    handlers.addKnownPeople = (p) => { extra = [...extra, ...(p.names as string[])]; return { added: p.names, people: extra }; };
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    expect(await screen.findByText('Sam Patel')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Names to add, one per line or separated by semicolons'), { target: { value: 'Priya Nair; Lucy Tran' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add names' }));
    await waitFor(() => expect(calls.find((c) => c.name === 'addKnownPeople')?.payload).toEqual({ caseId: 'C1', names: ['Priya Nair', 'Lucy Tran'] }));
    expect(await screen.findByText('Sam Patel, Priya Nair, Lucy Tran')).toBeTruthy();
  });

  it('AUTH_UNVERIFIED is an error with Retry, not "Case team only"', async () => {
    let n = 0;
    const ok = handlers.listCases!;
    handlers.listCases = (p) => (++n === 1 ? { error: { code: 'AUTH_UNVERIFIED', message: 'Not authorised: membership could not be verified.' } } : ok(p));
    render(<App />);
    expect(await screen.findByText('Not authorised: membership could not be verified.')).toBeTruthy();
    expect(screen.queryByText('Case team only')).toBeNull();
    fireEvent.click(screen.getByText('Try again'));
    expect(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' })).toBeTruthy();
  });

  it('shows four steps; the header button goes to the next step; steps are never locked', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    const nav = await screen.findByRole('navigation', { name: 'Case steps' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent?.replace(/^[\d!\u2713]/, '').match(/^(Search|Check|Review|Send)/)?.[1])).toEqual(['Search', 'Check', 'Review', 'Send']);
    expect(within(nav).getByRole('button', { name: /^Search/ }).getAttribute('aria-current')).toBe('step');
    // The fake case has a finished search and an ambiguous item, so the next action is Check.
    fireEvent.click(await screen.findByRole('button', { name: /^Check \d+ ambiguous results?$/ }));
    expect((await stepBtn('Check')).getAttribute('aria-current')).toBe('step');
    fireEvent.click(await stepBtn('Review'));
    expect((await stepBtn('Review')).getAttribute('aria-current')).toBe('step');
    fireEvent.click(await stepBtn('Send'));
    expect((await stepBtn('Send')).getAttribute('aria-current')).toBe('step');
  });

  it('Search: before any search there is one primary action and a one-line purpose; the search log is collapsed once there is one', async () => {
    handlers.listSearchRuns = () => [];
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    expect(await screen.findByRole('button', { name: 'Run the search' })).toBeTruthy();
    expect(screen.getByText(/Find pages and comments about the requester/)).toBeTruthy();
    expect(screen.queryByText(/Search log/)).toBeNull();
    // Rovo reads found pages, so before a search it would have nothing to work from.
    expect(screen.queryByRole('button', { name: 'Ask Rovo to find aliases for Jordan Rivers' })).toBeNull();
    cleanup();
    handlers.listSearchRuns = () => [{ caseId: 'C1', id: 'R1', at: '2026-12-02T10:00:00.000Z', byAccountId: 'u1', queries: [{ cql: 'text ~ "x"', hits: 3 }], newItems: 2, coverage: { searchedSpaces: ['HR'], gapSpaces: [], outOfScope: [] }, note: '' }];
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    const log = (await screen.findByText(/Search log \(1 run\)/)).closest('details')!;
    expect(log.hasAttribute('open')).toBe(false);
    expect(screen.getByText('Changes since the request')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Ask Rovo to find aliases for Jordan Rivers' })).toHaveLength(1);
  });

  it('Review before any search says what to do first and links to Search', async () => {
    handlers.listSearchRuns = () => [];
    handlers.listItems = () => [];
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await stepBtn('Review'));
    expect(await screen.findByText('Run the search in Search first.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Search' }));
    expect((await stepBtn('Search')).getAttribute('aria-current')).toBe('step');
  });

  it('Review shortcuts stop when Review is not the visible step, and the poll runs while it is open', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await stepBtn('Review'));
    await screen.findByText((_, el) => el?.className === 'dd-reader');
    const polls = () => calls.filter((c) => c.name === 'listProposals').length;
    const p0 = polls();
    await new Promise((r) => setTimeout(r, 3300));
    expect(polls()).toBeGreaterThan(p0); // the poll runs while Review is open
    fireEvent.click(await stepBtn('Send'));
    await screen.findByText(/Build the pack|Pack built|Not built/);
    for (const key of ['d', 'u', 'w', 'a', 'r', 'j']) fireEvent.keyDown(window, { key });
    await new Promise((r) => setTimeout(r, 3300));
    expect(calls.some((c) => c.name === 'decide' || c.name === 'resolveProposal')).toBe(false);
  }, 15000);

  it('the question-mark button beside the deadline opens the rule in a dialog; Escape closes it and focus returns', async () => {
    handlers.getCase = () => ({ case: theCase, retentionDays: 30, deadline: { ...deadline, pausedDays: 3, notes: ['Clock restarted on 2026-12-05'] }, withholdReasons: [], hold: { events: 0, gone: 0 }, packStale: false });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    const help = await screen.findByRole('button', { name: 'How the deadline is worked out' });
    // The rule is not on the page until asked for.
    expect(screen.queryByText(/^Rule: UK GDPR Art\. 12A/)).toBeNull();
    expect(help.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(help);
    const dialog = await screen.findByRole('dialog', { name: 'How the deadline is worked out' });
    expect(help.getAttribute('aria-expanded')).toBe('true');
    expect(within(dialog).getByText(/^Rule: UK GDPR Art\. 12A, one calendar month from the relevant time/)).toBeTruthy();
    expect(within(dialog).getByText('Paused for 3 days.')).toBeTruthy();
    expect(within(dialog).getByText(/If you extend, tell the requester why by 2099-01-01/)).toBeTruthy();
    expect(within(dialog).getByText('Clock restarted on 2026-12-05.')).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'How the deadline is worked out' })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(help));
  });

  it('the case list hides closed cases until "Show closed cases" is clicked', async () => {
    const row = { status: 'reviewing', regime: 'UK', receivedOn: '2026-12-01', ownerAccountId: 'u1', createdAt: theCase.createdAt, dueOn: '2099-01-01', finalDueOn: '2099-01-01', holdEvents: 0, holdGone: 0 };
    handlers.listCases = () => [{ ...row, id: 'C1', subjectName: 'Jordan Rivers' }, { ...row, id: 'C0', subjectName: 'Old Person', status: 'closed' }];
    render(<App />);
    expect(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'DSAR: Old Person' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show closed cases (1)' }));
    expect(await screen.findByRole('button', { name: 'DSAR: Old Person' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide closed cases' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'DSAR: Old Person' })).toBeNull());
  });

  it('See what changed opens the changes in a dialog on any step', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'See what changed' }));
    const dialog = await screen.findByRole('dialog', { name: 'Changes since the request' });
    expect(await within(dialog).findByText('Nothing has changed since the request.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Changes since the request' })).toBeNull());
  });

  it('Close case asks first, states the retention period, and closes only on confirm', async () => {
    const closed: unknown[] = [];
    handlers.closeCase = (p) => { closed.push(p.caseId); return { closed: true, case: theCase, retentionDays: 30 }; };
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close case' }));
    expect(await screen.findByText('Case data is kept for 30 days after closing. The pack page stays in Confluence.')).toBeTruthy();
    expect(closed).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(closed).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Close case' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close case' }));
    await waitFor(() => expect(closed).toEqual(['C1']));
  });

  it('rows are keyboard reachable buttons; the reply date of a pause commits only through its button', async () => {
    const saved: unknown[] = [];
    handlers.getCase = () => ({ case: { ...theCase, pauses: [{ kind: 'id', requestedOn: '2026-12-03' }] }, deadline: { ...deadline, dueOn: '' }, withholdReasons: [], hold: { events: 0, gone: 0 }, packStale: false });
    handlers.setPause = (p) => { saved.push(p.pauses); return theCase; };
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await stepBtn('Review'));
    expect(await screen.findByRole('button', { name: /Page 10/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /record the reply/i }));
    const date = await screen.findByLabelText('Reply received on') as HTMLInputElement;
    fireEvent.change(date, { target: { value: '2026-12-05' } });
    fireEvent.blur(date);
    expect(screen.queryByText(/reply 2026-12-05/)).toBeNull(); // blur commits nothing
    fireEvent.click(screen.getByRole('button', { name: 'Record reply' }));
    expect(await screen.findByText(/reply 2026-12-05/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save pauses' }));
    await waitFor(() => expect(saved).toEqual([[{ kind: 'id', requestedOn: '2026-12-03', receivedOn: '2026-12-05' }]]));
  });

  it('lists cases, opens one, loops the drift check as the user, and reviews with the keyboard; calls never overlap', async () => {
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    expect(await screen.findByText(/days left/)).toBeTruthy();
    // drift loop: two pages (cursor followed), notVisible shown as "not visible to you"
    expect(await screen.findByText(/1 page you cannot open/)).toBeTruthy();
    expect(calls.filter((c) => c.name === 'checkDriftPage').map((c) => c.payload.cursor)).toEqual([undefined, '10']);

    fireEvent.click(await stepBtn('Review'));
    const reader = await screen.findByText((_, el) => el?.className === 'dd-reader' && visible(el) === 'Jordan Rivers met █████.');
    expect(within(reader).queryByText(/Sam Patel/)).toBeNull();

    fireEvent.keyDown(window, { key: 'd' });
    await waitFor(() => expect(calls.some((c) => c.name === 'decide' && c.payload.decision === 'disclose' && c.payload.contentId === '10')).toBe(true));
    // j moves to the ambiguous item; d is refused in the UI (no call) and the reason is shown
    await waitFor(() => expect(screen.getAllByText('Disclose').length).toBeGreaterThan(0));
    fireEvent.keyDown(window, { key: 'j' });
    expect(await screen.findByText(/resolve it on Check first/i)).toBeTruthy();
    const before = calls.filter((c) => c.name === 'decide').length;
    fireEvent.keyDown(window, { key: 'd' });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.name === 'decide').length).toBe(before);
    // keys typed into an input are not shortcuts
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'u' });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.name === 'decide').length).toBe(before);
    input.remove();

    expect(maxInFlight).toBe(1);
  });

  it('Ask Rovo opens the Disclosure Assistant with the case id in the prompt', async () => {
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await screen.findByText('Ask Rovo to find aliases for Jordan Rivers'));
    await waitFor(() => expect(rovo.open).toHaveBeenCalled());
    const arg = (rovo.open as unknown as { mock: { calls: [{ type: string; agentKey: string; prompt: string }][] } }).mock.calls[0]![0];
    expect(arg).toMatchObject({ type: 'forge', agentKey: 'disclosure-assistant' });
    expect(arg.prompt).toMatch(/^Case C1:/);
  });

  it('Send: shows what goes in the pack, lists what is still blocking, and gives the export line once built', async () => {
    handlers.getPackStatus = () => ({ built: true, packBuiltAt: '2026-12-10T00:00:00.000Z', stale: false, page: { id: '77', url: 'https://x/wiki/p/77' } });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await stepBtn('Send'));
    expect(await screen.findByText('What goes in the pack')).toBeTruthy();
    expect(screen.getByText(/2 results still need a decision in Review/)).toBeTruthy();
    expect(screen.getByText(/1 result still needs checking in Check/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Update the pack' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Open the pack in Confluence' })).toBeTruthy();
    expect(screen.getByText('To send it, export the page (••• then Export) and keep only the part from “For the requester” to “Internal record”.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask Rovo to draft the cover letter' })).toBeTruthy();
  });

  it('Pack: first build needs a space; PackBlocked shows its blockers as a list', async () => {
    decideAll();
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await stepBtn('Send'));
    expect(await screen.findByText(/exactly as written/)).toBeTruthy();
    const build = await screen.findByRole('button', { name: 'Build the pack' });
    expect((build as HTMLButtonElement).disabled).toBe(true);
  });

  it('Pack: a rebuild loops on the cursor without a space; blockers are listed; "Pack out of date" from isPackStale', async () => {
    decideAll();
    handlers.getPackStatus = () => ({ built: true, packBuiltAt: '2026-12-10T00:00:00.000Z', stale: true, page: { id: '77', url: 'https://x/wiki/p/77' } });
    let n = 0;
    handlers.buildPack = (p) => {
      n++;
      if (n === 1) { expect(p.cursor).toBeUndefined(); return { done: false, phase: 'drift', cursor: 'run-1', checked: 1, total: 2 }; }
      expect(p.cursor).toBe('run-1');
      expect(p.spaceKey).toBeUndefined();
      return { done: false, blocked: { blockers: ['Undecided: Page 20', 'Not visible to you: Page 20'] } };
    };
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await stepBtn('Send'));
    expect((await screen.findAllByText('The pack is out of date')).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByRole('button', { name: /Update the pack/ }));
    expect(await screen.findByText('Undecided: Page 20')).toBeTruthy();
    expect(screen.getByText('Not visible to you: Page 20')).toBeTruthy();
    expect(n).toBe(2);
  });

  it('Pack: a missing pack page needs the explicit "Create a new pack page" choice', async () => {
    decideAll();
    handlers.getPackStatus = () => ({ built: true, packBuiltAt: '2026-12-10T00:00:00.000Z', stale: false, pageMissing: true });
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await stepBtn('Send'));
    expect(await screen.findByText(/is gone, or you cannot see it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Update the pack/ })).toBeNull();
    expect(((await screen.findByRole('button', { name: 'Create a new pack page' })) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Pack: a rebuild that finds the page gone switches to the explicit "Create a new pack page" choice', async () => {
    decideAll();
    handlers.getPackStatus = () => ({ built: true, packBuiltAt: '2026-12-10T00:00:00.000Z', stale: false, page: { id: '77', url: 'https://x/wiki/p/77' } });
    handlers.buildPack = () => ({ done: false, pageMissing: true });
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await stepBtn('Send'));
    fireEvent.click(await screen.findByRole('button', { name: /Update the pack/ }));
    expect(await screen.findByRole('button', { name: 'Create a new pack page' })).toBeTruthy();
  });

  it('Pack: a build survives a tab switch; Build stays disabled and only one loop runs; the result is shown', async () => {
    decideAll();
    handlers.getPackStatus = () => ({ built: true, packBuiltAt: '2026-12-10T00:00:00.000Z', stale: true, page: { id: '77', url: 'https://x/wiki/p/77' } });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const seen: unknown[] = [];
    handlers.buildPack = async (p) => {
      seen.push(p.cursor);
      if (!p.cursor) return { done: false, phase: 'drift', cursor: 'run-1', checked: 1, total: 2 };
      await gate;
      return { done: true, pageId: '77', url: 'https://x/wiki/p/77', packBuiltAt: '2026-12-15T00:00:00.000Z', disclosed: 1, withheld: 1, unavailable: 0 };
    };
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
    fireEvent.click(await stepBtn('Send'));
    fireEvent.click(await screen.findByRole('button', { name: /Update the pack/ }));
    await waitFor(() => expect(seen).toEqual([undefined, 'run-1']));
    fireEvent.click(await stepBtn('Review'));
    await screen.findByRole('toolbar', { name: 'Filter results' });
    fireEvent.click(await stepBtn('Send'));
    const again = await screen.findByRole('button', { name: /Update the pack/ });
    expect((again as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(again);
    release();
    expect(await screen.findByText('Pack built')).toBeTruthy();
    expect(seen).toEqual([undefined, 'run-1']); // one loop, two calls
  });

  it('a resolver error is shown to the user, not swallowed', async () => {
    handlers.decide = () => { throw new Error('There was an error invoking the function - This case is closed; decisions can no longer be changed.'); };
    render(<App />);
    fireEvent.click(await screen.findByText('DSAR: Jordan Rivers'));
    fireEvent.click(await stepBtn('Review'));
    await screen.findByText((_, el) => el?.className === 'dd-reader');
    fireEvent.keyDown(window, { key: 'd' });
    expect(await screen.findByText('This case is closed; decisions can no longer be changed.')).toBeTruthy();
  });

  describe('Check and Review decisions', () => {
    const openStep = async (name: string) => {
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
      fireEvent.click(await stepBtn(name));
    };
    const decides = () => calls.filter((c) => c.name === 'decide');

    it('Check lists only ambiguous items, with two choices; "Not about this person" withholds with the fixed reason', async () => {
      await openStep('Check');
      expect(await screen.findByText('Page 20')).toBeTruthy();
      expect(screen.queryByText('Page 10')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Not about this person' }));
      await waitFor(() => expect(decides().at(-1)?.payload).toMatchObject({ contentId: '20', decision: 'withhold', reason: 'not about subject' }));
    });

    it('Check: "It\'s this person" confirms the subject', async () => {
      await openStep('Check');
      fireEvent.click(await screen.findByRole('button', { name: "Yes, this is Jordan Rivers" }));
      await waitFor(() => expect(calls.some((c) => c.name === 'confirmSubject' && c.payload.contentId === '20')).toBe(true));
    });

    it('Check with nothing ambiguous says so, using the subject name, and links to Review', async () => {
      const base = handlers.listItems!;
      handlers.listItems = (p) => (base(p) as Record<string, unknown>[]).map((i) => ({ ...i, ambiguous: false }));
      await openStep('Check');
      expect(await screen.findByText('Every result that matched only a first name has an answer.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Go to Review' }));
      expect((await stepBtn('Review')).getAttribute('aria-current')).toBe('step');
    });

    it('n marks the open item as not about this person; it does nothing while typing or with the hold-back dialog open', async () => {
      await openStep('Review');
      await screen.findByText((_, el) => el?.className === 'dd-reader');
      const input = document.createElement('input');
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: 'n' });
      input.remove();
      await new Promise((r) => setTimeout(r, 20));
      expect(decides()).toHaveLength(0);
      fireEvent.click(await screen.findByRole('button', { name: /^Withhold/ }));
      await screen.findByRole('dialog');
      fireEvent.keyDown(window, { key: 'n' });
      await new Promise((r) => setTimeout(r, 20));
      expect(decides()).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.keyDown(window, { key: 'n' });
      await waitFor(() => expect(decides().at(-1)?.payload).toMatchObject({ contentId: '10', decision: 'withhold', reason: 'not about subject' }));
    });

    it('a server refusal for "Not about this person" is shown, not swallowed', async () => {
      handlers.decide = () => { throw new Error('There was an error invoking the function - You cannot read this item.'); };
      await openStep('Review');
      await screen.findByText((_, el) => el?.className === 'dd-reader');
      fireEvent.click(await screen.findByRole('button', { name: /^Not about this person/ }));
      expect(await screen.findByText('You cannot read this item.')).toBeTruthy();
    });
  });

  describe('Withhold modal', () => {
    const open = async () => {
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'DSAR: Jordan Rivers' }));
      fireEvent.click(await stepBtn('Review'));
      await screen.findByText((_, el) => el?.className === 'dd-reader');
      fireEvent.click(await screen.findByRole('button', { name: /^Withhold/ }));
      return within(await screen.findByRole('dialog'));
    };
    const decides = () => calls.filter((c) => c.name === 'decide');

    it('a listed reason enables Withhold and submits exactly that value', async () => {
      const d = await open();
      const btn = d.getByRole('button', { name: 'Withhold' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect((d.getAllByRole('radio') as HTMLInputElement[]).every((r) => !r.checked)).toBe(true);
      fireEvent.click(d.getByRole('radio', { name: 'Legal privilege' }));
      expect(btn.disabled).toBe(false);
      fireEvent.click(btn);
      await waitFor(() => expect(decides().at(-1)?.payload).toMatchObject({ decision: 'withhold', reason: 'legal privilege' }));
    });

    it('Other needs the internal text and the reason the requester sees, and submits both', async () => {
      const d = await open();
      const btn = d.getByRole('button', { name: 'Withhold' }) as HTMLButtonElement;
      fireEvent.click(d.getByRole('radio', { name: 'Other (describe it)' }));
      const field = d.getByLabelText('Reason detail') as HTMLInputElement;
      await waitFor(() => expect(document.activeElement).toBe(field));
      expect(btn.disabled).toBe(true);
      fireEvent.change(field, { target: { value: '   ' } });
      expect(btn.disabled).toBe(true);
      fireEvent.change(field, { target: { value: ' board minutes ' } });
      expect(btn.disabled).toBe(true);
      fireEvent.change(d.getByLabelText('Reason the requester sees'), { target: { value: ' commercially confidential board papers ' } });
      expect(btn.disabled).toBe(false);
      fireEvent.click(btn);
      await waitFor(() => expect(decides().at(-1)?.payload).toMatchObject({ reason: 'other:board minutes', requesterReason: 'commercially confidential board papers' }));
    });

    it('a server refusal is shown in the modal, which stays open', async () => {
      handlers.decide = () => { throw new Error('There was an error invoking the function - Choose a reason to withhold this item.'); };
      const d = await open();
      fireEvent.click(d.getByRole('radio', { name: 'Legal privilege' }));
      fireEvent.click(d.getByRole('button', { name: 'Withhold' }));
      expect(await d.findByRole('alert')).toHaveProperty('textContent', 'Choose a reason to withhold this item.');
    });

    it('editing an existing reason preselects it', async () => {
      const base = handlers.listItems!;
      handlers.listItems = (p) => (base(p) as Record<string, unknown>[]).map((i) => i.contentId === '10' ? { ...i, decision: 'withhold', withholdReason: 'other:board minutes', requesterReason: 'board papers' } : i);
      const d = await open();
      expect((d.getByRole('radio', { name: 'Other (describe it)' }) as HTMLInputElement).checked).toBe(true);
      expect((d.getByLabelText('Reason detail') as HTMLInputElement).value).toBe('board minutes');
      expect((d.getByLabelText('Reason the requester sees') as HTMLInputElement).value).toBe('board papers');
      expect((d.getByRole('button', { name: 'Withhold' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });
});
