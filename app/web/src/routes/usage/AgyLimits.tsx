import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, type AgyWindowSummary } from '../../lib/api.js';
import DataTable from '../../components/DataTable.js';
import LineChart from '../../components/charts/LineChart.js';
import StackedBars, { type BarSeries } from '../../components/charts/StackedBars.js';
import { useAppTimezone } from '../../lib/useTimezone.js';
import { zoned } from '../../lib/time.js';
import { formatTokens, TYPE_SERIES } from './format.js';

const RANGES = [{ label: '24 h', days: 1 }, { label: '7 d', days: 7 }, { label: '30 d', days: 30 }, { label: '90 d', days: 90 }];
const AGY_SERIES = TYPE_SERIES.filter((s) => s.key !== 'cache_write');

function WindowCard({ title, summary }: { title: string; summary: AgyWindowSummary | undefined }) {
  const total = Number(summary?.total ?? 0);
  const calls = Number(summary?.calls ?? 0);
  const sessions = Number(summary?.sessions ?? 0);
  const output = Number(summary?.output ?? 0);
  const cacheRead = Number(summary?.cache_read ?? 0);
  return (
    <div className="rounded border border-[var(--rule)] bg-[var(--paper-sunk)] p-3">
      <div className="text-xs font-medium text-[var(--ink-dim)]">{title}</div>
      <div className="mt-1 text-xl font-semibold">{formatTokens(total)} tokens</div>
      <div className="text-xs text-[var(--ink-dim)]">{calls} calls · {sessions} {sessions === 1 ? 'session' : 'sessions'}</div>
      <div className="mt-1 text-xs text-[var(--ink-faint)]">Output {formatTokens(output)} · Cache read {formatTokens(cacheRead)}</div>
    </div>
  );
}

/** Rolling token and request burn for Antigravity CLI (agy), since agy does not publish quota % to disk/API. */
export default function AgyLimits() {
  const [sp, setSp] = useSearchParams();
  const { tz, source: tzSource } = useAppTimezone();
  const days = Number(sp.get('days')) || 7;
  const hourly = sp.get('bucket') !== 'day';
  const bucket: 'hour' | 'day' = hourly && days <= 31 ? 'hour' : 'day';
  const [from, to] = useMemo(() => {
    const end = new Date(Math.ceil(Date.now() / 3600_000) * 3600_000);
    return [new Date(end.getTime() - days * 86400_000).toISOString(), end.toISOString()];
  }, [days]);

  const update = (fn: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(sp);
    fn(next);
    setSp(next, { replace: true });
  };
  const setDays = (d: number) => update((n) => { if (d === 7) n.delete('days'); else n.set('days', String(d)); });
  const setHourly = (h: boolean) => update((n) => { if (h) n.delete('bucket'); else n.set('bucket', 'day'); });

  const q = useQuery({
    queryKey: ['usage-agy-limits', from, to, bucket, tz],
    queryFn: () => api.usageAgyLimits({ from, to, bucket, tz }),
    refetchInterval: 60_000,
  });

  const rows = q.data?.series ?? [];
  const buckets = useMemo(() => rows.map((r) => r.bucket), [rows]);
  const bars: BarSeries[] = useMemo(() => AGY_SERIES.map((s) => ({
    key: s.key,
    label: s.label,
    color: s.color,
    values: rows.map((r) => Number(r[s.key] ?? 0)),
  })), [rows]);

  const rollingPoints = useMemo(() => rows
    .filter((r) => r.rolling_5h_tokens !== null)
    .map((r) => ({ x: Date.parse(r.bucket), y: Number(r.rolling_5h_tokens ?? 0) })), [rows]);
  const maxRolling = useMemo(() => Math.max(10_000, ...rollingPoints.map((p) => p.y)), [rollingPoints]);
  const fmtBucket = (b: string) => new Date(b).toLocaleString([], bucket === 'hour'
    ? { timeZone: tz, month: 'short', day: 'numeric', hour: '2-digit', hourCycle: 'h23' }
    : { timeZone: tz, month: 'short', day: 'numeric' });

  return (
    <div className="h-full overflow-auto p-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {RANGES.map((r) => (
          <button key={r.label} type="button" onClick={() => setDays(r.days)}
            className={`rounded px-2 py-1 ${days === r.days ? 'bg-[var(--paper-sunk)] text-[var(--ink)]' : 'text-[var(--ink-dim)]'}`}>{r.label}</button>
        ))}
        <label className="ml-3">
          <input type="checkbox" checked={bucket === 'hour'} disabled={days > 31} onChange={(e) => setHourly(e.target.checked)} /> per hour
        </label>
        <span className="ml-auto text-xs text-[var(--ink-dim)]" title={tzSource === 'setting' ? 'from secondbrain.json' : 'this browser'}>
          time zone {tz} ({tzSource === 'setting' ? 'vault setting' : 'this browser'})
        </span>
      </div>

      <p className="text-xs text-[var(--ink-dim)]">
        {q.data?.note ?? 'Antigravity CLI (agy) does not publish quota percentages or reset times to disk or API. This view tracks rolling token and request burn from uploaded agy transcripts.'}
      </p>

      {q.isError && <div className="text-sm text-red-600" role="alert">Antigravity usage did not load.</div>}

      <section aria-label="Antigravity rolling burn windows">
        <h2 className="text-sm font-semibold">Rolling burn windows (agy)</h2>
        <div className="mt-1 grid gap-3 sm:grid-cols-3">
          <WindowCard title="Last 5 hours" summary={q.data?.windows.five_hour} />
          <WindowCard title="Last 24 hours" summary={q.data?.windows.twenty_four_hour} />
          <WindowCard title="Last 7 days" summary={q.data?.windows.seven_day} />
        </div>
      </section>

      {bucket === 'hour' && (
        <section>
          <h2 className="text-sm font-semibold">Rolling 5-hour token burn over time</h2>
          <p className="text-xs text-[var(--ink-dim)]">Each point sums the trailing 5 hours of agy tokens up to that hour.</p>
          <LineChart label="Rolling 5-hour token burn" yMax={maxRolling} xMin={Date.parse(from)} xMax={Date.parse(to)}
            ticks={[0, Math.round(maxRolling / 2), maxRolling]} formatY={formatTokens}
            lines={[{ key: '5h-burn', color: 'var(--chart-line)', points: rollingPoints }]} />
        </section>
      )}

      <section>
        <h2 className="text-sm font-semibold">Antigravity tokens per {bucket}</h2>
        <StackedBars buckets={buckets} series={bars} selected={null} onSelect={() => {}} formatBucket={fmtBucket} formatValue={formatTokens} />
        <div className="flex flex-wrap gap-3 text-xs text-[var(--ink-dim)]">
          {bars.map((s) => <span key={s.key}><span className="inline-block h-2 w-2" style={{ background: s.color }} /> {s.label}</span>)}
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold">By model</h2>
        <DataTable label="Antigravity usage by model" phone="scroll" className="w-full text-sm">
          <thead className="text-left text-xs text-[var(--ink-dim)]"><tr>
            <th>Model</th><th className="text-right">Sessions</th><th className="text-right">Calls</th>
            <th className="text-right">Total</th><th className="text-right">Input</th><th className="text-right">Cache read</th><th className="text-right">Output</th><th>Last call</th>
          </tr></thead>
          <tbody>
            {(q.data?.models ?? []).map((m) => (
              <tr key={m.model} className="border-t border-[var(--rule)]">
                <td>{m.model}</td>
                <td className="text-right">{m.sessions}</td>
                <td className="text-right">{m.calls}</td>
                <td className="text-right">{formatTokens(Number(m.total))}</td>
                <td className="text-right">{formatTokens(Number(m.input))}</td>
                <td className="text-right">{formatTokens(Number(m.cache_read))}</td>
                <td className="text-right">{formatTokens(Number(m.output))}</td>
                <td>{m.last_at ? zoned(m.last_at, tz) : ''}</td>
              </tr>
            ))}
            {q.isSuccess && (q.data?.models?.length ?? 0) === 0 && (
              <tr><td colSpan={8} className="py-2 text-xs text-[var(--ink-faint)]">No Antigravity (agy) calls recorded in this range.</td></tr>
            )}
          </tbody>
        </DataTable>
      </section>
    </div>
  );
}
