import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import Usage from '../src/routes/usage/Usage.js';

const AGY_LIMITS = {
  bucket: 'hour',
  tz: 'UTC',
  note: 'Antigravity CLI (agy) does not publish quota percentages or reset times to disk or API. This view tracks rolling token and request burn from uploaded agy transcripts.',
  windows: {
    five_hour: { calls: 4, sessions: 1, input: 10_000, cache_read: 20_000, output: 1_500, thinking: 0, total: 31_500 },
    twenty_four_hour: { calls: 8, sessions: 2, input: 25_000, cache_read: 40_000, output: 3_000, thinking: 0, total: 68_000 },
    seven_day: { calls: 12, sessions: 3, input: 50_000, cache_read: 80_000, output: 5_000, thinking: 0, total: 135_000 },
  },
  series: [
    { bucket: '2026-12-01T14:00:00.000Z', calls: 2, sessions: 1, input: 5_000, cache_read: 10_000, output: 700, thinking: 0, total: 15_700, rolling_5h_tokens: 15_700, rolling_5h_calls: 2 },
    { bucket: '2026-12-01T15:00:00.000Z', calls: 2, sessions: 1, input: 5_000, cache_read: 10_000, output: 800, thinking: 0, total: 15_800, rolling_5h_tokens: 31_500, rolling_5h_calls: 4 },
  ],
  models: [
    { model: 'gemini-4-hydrogen-medium', calls: 12, sessions: 3, input: 50_000, cache_read: 80_000, output: 5_000, thinking: 0, total: 135_000, last_at: '2026-12-01T15:42:42.000Z' },
  ],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Usage Agy limits tab', () => {
  it('renders the Agy limits tab and displays rolling burn windows and model breakdown', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/usage/config') ? { subscriptions: [], credits: [], sections: ['ledger', 'agy-limits'] }
        : url.includes('/meta') ? { timezone: 'UTC', modules: ['usage'] }
          : url.includes('/usage/agy-limits') ? AGY_LIMITS
            : url.includes('/usage/series') ? { bucket: 'hour', tz: 'UTC', rows: [] }
              : url.includes('/usage/facets') ? { total: { calls: 0, tokens: 0 }, facets: {} }
                : url.includes('/usage/runs') ? { runs: [] }
                  : url.includes('/usage/org-wakes') ? { agents: [] }
                    : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetcher);

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><Usage /></MemoryRouter>
      </QueryClientProvider>,
    );

    const tab = await screen.findByRole('tab', { name: 'Agy limits' });
    fireEvent.click(tab);

    await waitFor(() => expect(fetcher.mock.calls.some(([u]) => String(u).includes('/usage/agy-limits'))).toBe(true));
    expect(await screen.findByText('31.5k tokens')).toBeTruthy();
    expect(screen.getByText('68.0k tokens')).toBeTruthy();
    expect(screen.getByText('135.0k tokens')).toBeTruthy();
    expect(screen.getByText('gemini-4-hydrogen-medium')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Rolling 5-hour token burn' })).toBeTruthy();
  });
});
