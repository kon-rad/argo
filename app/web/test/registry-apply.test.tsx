import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import RegistryApply from '../src/routes/RegistryApply.js';

const PLAN = {
  baseRevision: null, revision: 'r'.repeat(64),
  changes: [
    { section: 'machines', id: 'm4', kind: 'added', before: null, after: { id: 'm4', enabled: true, commands: ['count-words'] } },
    { section: 'commands', id: 'count-words', kind: 'added', before: null, after: { id: 'count-words', handler: 'word-count' } },
  ],
};
function mount(plan: unknown, applyStatus = 200) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/registry/preview')) return Response.json(plan);
    if (url.endsWith('/registry/apply')) return applyStatus === 200 ? Response.json({ revision: 'r'.repeat(64) }) : Response.json({ error: { message: 'Registry changed since preview' } }, { status: applyStatus });
    return new Response('{}', { status: 404 });
  }));
  render(<QueryClientProvider client={new QueryClient()}><RegistryApply /></QueryClientProvider>);
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Registry apply', () => {
  it('previews the diff, then applies exactly the previewed revisions', async () => {
    const calls = mount(PLAN);
    fireEvent.click(screen.getByText('Check for changes'));
    expect((await screen.findByTestId('registry-changes')).textContent).toMatch(/added machine m4.*enabled; commands: count-words/);
    expect(calls.some(c => c.url.endsWith('/registry/apply'))).toBe(false);
    fireEvent.click(screen.getByText('Apply 2 changes'));
    await screen.findByText(/Machines can now pair/);
    expect(calls.at(-1)).toEqual({ url: '/api/host-pilot/registry/apply', body: { baseRevision: null, revision: 'r'.repeat(64) } });
  });
  it('offers no apply when nothing changed', async () => {
    mount({ ...PLAN, baseRevision: 'b'.repeat(64), changes: [] });
    fireEvent.click(screen.getByText('Check for changes'));
    await screen.findByText(/already matches/);
    expect(screen.queryByText(/^Apply/)).toBeNull();
  });
  it('shows a stale-preview refusal instead of claiming success', async () => {
    mount(PLAN, 409);
    fireEvent.click(screen.getByText('Check for changes'));
    fireEvent.click(await screen.findByText('Apply 2 changes'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/changed since preview/));
    expect(screen.queryByText(/Machines can now pair/)).toBeNull();
  });
});
