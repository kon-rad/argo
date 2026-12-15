import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import NavMenu, { currentItem, type NavItem } from '../src/components/NavMenu.js';

const items = [{ to: '/agents', label: 'Agents' }, { to: '/usage', label: 'Usage' }, { to: '/cron', label: 'Cron' }];
function Section({ entries }: { entries: NavItem[] }) {
  const { pathname } = useLocation();
  return <NavMenu label="Agents" items={entries} current={currentItem([['Agents', entries]], pathname)} />;
}

const setup = (path = '/', entries: NavItem[] = items) => render(
  <MemoryRouter initialEntries={[path]}>
    <Section entries={entries} />
    <Routes><Route path="*" element={<div data-testid="page" />} /></Routes>
  </MemoryRouter>);

afterEach(cleanup);

describe('NavMenu', () => {
  it('opens on click, lists its links, and closes on Escape', () => {
    setup();
    const button = screen.getByRole('button', { name: /agents/i });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const usage = screen.getByRole('menuitem', { name: 'Usage' });
    expect(usage.getAttribute('href')).toBe('/usage');
    usage.focus();
    fireEvent.keyDown(usage, { key: 'Escape' });
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole('menuitem', { name: 'Usage' })).toBeNull();
  });

  it('closes after choosing a link and on a click outside', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: /agents/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Usage' }));
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /agents/i }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('marks the most specific link current when two routes match', () => {
    setup('/usage/session/mac/s1', [...items, { to: '/usage/session', label: 'Sessions' }]);
    const button = screen.getByRole('button', { name: /agents/i });
    expect(button.getAttribute('data-active')).toBe('true');
    fireEvent.click(button);
    expect(screen.getByRole('menuitem', { name: 'Sessions' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('menuitem', { name: 'Usage' }).hasAttribute('aria-current')).toBe(false);
  });

  it('marks a note URL as Browse and keeps its original link', () => {
    setup('/file/Areas/notes.md', [{ to: '/', label: 'Browse', end: true, also: ['/file/*'] }]);
    const button = screen.getByRole('button', { name: /agents/i });
    expect(button.getAttribute('data-active')).toBe('true');
    fireEvent.click(button);
    const browse = screen.getByRole('menuitem', { name: 'Browse' });
    expect(browse.getAttribute('aria-current')).toBe('page');
    expect(browse.getAttribute('href')).toBe('/');
  });
});
