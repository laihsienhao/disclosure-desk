import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { FirstRun } from './FirstRun';

afterEach(cleanup);

describe('FirstRun', () => {
  it('with no case team lists the three setup steps, none done', () => {
    render(<FirstRun access="no-group" refusal="Not authorised: no case team group is configured." />);
    expect(screen.getByText('A Confluence admin chooses the case team')).toBeTruthy();
    expect(screen.getByText(/Confluence settings, then Disclosure Desk in the sidebar/)).toBeTruthy();
    expect(screen.getByText('Load the sample case')).toBeTruthy();
    expect(screen.getByText('Open the sample case')).toBeTruthy();
    expect(screen.queryByText('(done)')).toBeNull();
    expect(screen.getByText('Not authorised: no case team group is configured.')).toBeTruthy();
  });
  it('with access but no cases shows the first item as done', () => {
    render(<FirstRun access="ok" />);
    expect(screen.getByText('(done)', { exact: false })).toBeTruthy();
    expect(document.querySelectorAll('li[data-done="true"]').length).toBe(1);
  });
});
