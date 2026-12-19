import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import Appearance, { useAppearance } from '../src/components/Appearance.js';

const KEY = 'zovo.appearance.v1';
const saved = new Map<string, string>();
const storage = {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => { saved.set(key, value); },
};

beforeEach(() => vi.stubGlobal('localStorage', storage));

function Header() {
  return <Appearance {...useAppearance()} />;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  saved.clear();
  for (const key of ['space', 'size', 'theme']) delete document.documentElement.dataset[key];
});

describe('Appearance', () => {
  it('applies each preference independently and restores valid settings after a reload', () => {
    window.localStorage.setItem(KEY, JSON.stringify({ space: 'relaxed', size: 'bad', theme: 'dark' }));
    const view = render(<Header />);
    expect(document.documentElement.dataset).toMatchObject({ space: 'relaxed', size: 'medium', theme: 'dark' });

    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Large' }));
    expect(document.documentElement.dataset).toMatchObject({ space: 'relaxed', size: 'large', theme: 'dark' });
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual({ space: 'relaxed', size: 'large', theme: 'dark' });

    view.unmount();
    render(<Header />);
    expect(document.documentElement.dataset).toMatchObject({ space: 'relaxed', size: 'large', theme: 'dark' });
  });

  it('resets all values and returns focus when dismissed', () => {
    window.localStorage.setItem(KEY, JSON.stringify({ space: 'compact', size: 'small', theme: 'light' }));
    render(<Header />);
    const trigger = screen.getByRole('button', { name: 'Appearance' });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Compact' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
    expect(document.documentElement.dataset).toMatchObject({ space: 'standard', size: 'medium', theme: 'system' });

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Appearance' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(document.activeElement).toBe(trigger);
  });

  it('still applies changes when browser storage is unavailable', () => {
    vi.spyOn(storage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<Header />);
    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('status').textContent).toBe('Preferences apply to this session only.');
  });
});
