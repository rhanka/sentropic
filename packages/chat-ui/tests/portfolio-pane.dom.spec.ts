import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import PortfolioPane from '../src/pane/PortfolioPane.svelte';
import type { PortfolioPaneProps } from '../src/pane/props.js';

afterEach(cleanup);
const props: PortfolioPaneProps = {
  layout: 'rail', nodes: [], decisions: [], tracking: [], scope: null, scopeLabel: '', activeTab: 'decisions',
  onClose: vi.fn(), splitStorage: null,
  words: {
    title: 'Portfolios', navigation: 'Sessions', resize: 'Resize', expand: 'Expand', collapse: 'Collapse',
    open: 'Open', decisions: 'Decisions', tracking: 'Tracking', activityTabs: 'Activity',
    decisionsUnavailable: 'Unavailable', trackingUnavailable: 'Unavailable', search: 'Search', close: 'Close',
  },
};

it('shows a splitter only between open sections and restores the selected size', async () => {
  const { component } = render(PortfolioPane, props);
  const separator = () => screen.queryByRole('separator', { name: 'Resize' });
  await fireEvent.keyDown(separator()!, { key: 'ArrowUp' });
  expect(separator()?.getAttribute('aria-valuenow')).toBe('35');
  await fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
  expect(separator()).toBeNull();
  await component.focusSection('activity');
  expect(document.activeElement?.textContent?.trim()).toBe('Activity');
  expect(separator()?.getAttribute('aria-valuenow')).toBe('35');
  expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
});

it('opens search by keyboard shortcut and clears the filter on escape', async () => {
  const onSearch = vi.fn();
  const { component } = render(PortfolioPane, { ...props, onSearch, openSections: ['activity'] });
  await component.focusSection('search');
  const field = screen.getByRole('searchbox');
  expect(document.activeElement).toBe(field);
  await fireEvent.input(field, { target: { value: 'notes' } });
  expect(onSearch).toHaveBeenLastCalledWith('notes');
  await fireEvent.keyDown(field, { key: 'Escape' });
  expect(onSearch).toHaveBeenLastCalledWith('');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search' }));
});
