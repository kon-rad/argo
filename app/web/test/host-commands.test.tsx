import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import Hosts from '../src/routes/Hosts.js';
import HostCommands from '../src/routes/HostCommands.js';

const sha = 'a'.repeat(64);
const output = { id: '11111111-1111-4111-8111-111111111111', bytes: 12, sha256: sha };
const command = (id: string, availability: string, extra: Record<string, unknown> = {}) => ({
  id, handler: 'word-count', permitted: true, availability, inputSchema: {}, outputSchema: {}, grantedTo: ['writer'],
  hosts: availability === 'unconfigured' ? [] : [{ id: 'sample-host', slots: 2, online: availability !== 'offline', lastSeen: availability === 'offline' ? null : new Date().toISOString(), freeSlots: availability === 'busy' ? 0 : 2 }],
  ...extra,
});
const run = (id: string, delivery: string, extra: Record<string, unknown> = {}) => ({
  id, command: 'count-words', machine: null, state: 'queued', attempt: null, parentTicket: 't_abc123', requester: 'agent:writer:7',
  createdAt: '2026-11-30T01:00:00Z', startedAt: null, finishedAt: null, result: null, logs: [{ at: '2026-11-30T01:00:00Z', event: 'submitted' }],
  delivery, failurePhase: null, failureReason: null, commandRevision: 'c'.repeat(64), registryRevision: 'd'.repeat(64), input: null, output: null, ...extra,
});
const CATALOG = { revision: 'e'.repeat(64), commands: [command('count-words', 'offline'), command('render', 'unconfigured', { grantedTo: [] })] };
const HISTORY = { runs: [
  run('run-queued', 'queued'),
  run('run-failed', 'failed', { state: 'failed', machine: 'sample-host', attempt: 'attempt-1234', failurePhase: 'preflight',
    failureReason: 'Input digest mismatch at ~/work', logs: [{ at: '2026-11-30T01:00:00Z', event: 'submitted' }, { at: '2026-11-30T01:01:00Z', event: 'failed: Input digest mismatch at ~/work' }] }),
  run('run-done', 'delivered', { state: 'succeeded', machine: 'sample-host', attempt: 'attempt-5678', startedAt: '2026-11-30T01:00:30Z', finishedAt: '2026-11-30T01:00:40Z',
    input: { ...output, id: '22222222-2222-4222-8222-222222222222' }, output, result: { attempt: 'attempt-5678', generation: 1, outcome: 'succeeded', count: 3, output } }),
] };

function mount(catalog: unknown = CATALOG, history: unknown = HISTORY) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/host-pilot/commands')) return Response.json(catalog);
    if (url.startsWith('/api/host-pilot/history')) return Response.json(history);
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><MemoryRouter><HostCommands /></MemoryRouter></QueryClientProvider>);
  return fetchMock;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Host commands page', () => {
  it('shows permissions and availability for offline and unconfigured commands', async () => {
    mount();
    const row = await screen.findByTestId('command-count-words');
    expect(within(row).getByText('Offline')).toBeTruthy();
    expect(within(row).getByText('writer')).toBeTruthy();
    expect(within(row).getByText(/never seen/)).toBeTruthy();
    const render_ = screen.getByTestId('command-render');
    expect(within(render_).getByText('No host configured')).toBeTruthy();
    expect(within(render_).getByText('No agent can request this')).toBeTruthy();
  });

  it('distinguishes queued, failed and delivered runs with ticket, machine, attempt and outputs', async () => {
    mount();
    const queued = await screen.findByTestId('run-run-queued');
    expect(within(queued).getByText('Queued')).toBeTruthy();
    expect(within(queued).getByText('Waiting: every eligible host is offline')).toBeTruthy();
    expect(within(queued).getByRole('link', { name: 't_abc123' }).getAttribute('href')).toBe('/board/t_abc123');

    const failed = screen.getByTestId('run-run-failed');
    expect(within(failed).getByText('Failed')).toBeTruthy();
    expect(within(failed).getByText('sample-host')).toBeTruthy();
    expect(within(failed).getByText('attempt-')).toBeTruthy();
    expect(within(failed).getByText('Stopped before launch: staging or preflight')).toBeTruthy();
    expect(within(failed).getByTestId('failure-reason').textContent).toBe('Input digest mismatch at ~/work');

    const done = screen.getByTestId('run-run-done');
    expect(within(done).getByText('Delivered')).toBeTruthy();
    expect(within(done).getByText(/Result: 3 words/)).toBeTruthy();
    expect(within(done).getByText(/Output: /, { selector: 'li' })).toBeTruthy();
    expect(within(done).getByRole('link', { name: 'Download output' }).getAttribute('href')).toBe('/api/host-pilot/requests/run-done/output');
  });

  it('filters by state and sends command, machine and ticket filters to the server', async () => {
    const fetchMock = mount();
    await screen.findByTestId('run-run-done');
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'failed' } });
    expect(screen.queryByTestId('run-run-done')).toBeNull();
    expect(screen.getByTestId('run-run-failed')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Ticket'), { target: { value: 't_abc123' } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('ticket=t_abc123'))).toBe(true));
  });

  it('explains the empty state and a failed load without inventing data', async () => {
    mount({ revision: 'e'.repeat(64), commands: [] }, { runs: [] });
    expect(await screen.findByText(/No commands are applied yet/)).toBeTruthy();
    expect(await screen.findByText('No runs match.')).toBeTruthy();
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><MemoryRouter><HostCommands /></MemoryRouter></QueryClientProvider>);
    expect((await screen.findAllByRole('alert')).length).toBe(2);
  });
});

it('lists reusable commands from the mounted Hosts page', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/nodes/reusable-commands') return Response.json({
      machines: [{ machine: 'script-host', commands: ['render-notes'], reported_at: '2026-11-30T01:00:00Z' }],
    });
    return new Response('{}', { status: 404 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><Hosts /></MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole('tab', { name: 'Reusable Commands' }));
  const table = await screen.findByRole('table', { name: 'Reusable commands' });
  expect(within(table).getByText('render-notes')).toBeTruthy();
  expect(within(table).getByText('script-host')).toBeTruthy();
  expect(within(table).queryByRole('button')).toBeNull();
});
