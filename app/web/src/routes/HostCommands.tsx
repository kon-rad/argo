import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { DiscoveredCommand, HostAvailability, HostCommandDelivery, HostCommandHistoryEntry } from '@secondbrain/contracts/hosts';
import { request } from '../lib/http.js';
import { ago } from '../lib/time.js';
import DataTable from '../components/DataTable.js';

/**
 * Host Commands: what the applied policy lets an agent run, which configured machines can serve each command
 * right now, and the history of every run. The owner session sees the full registry. Everything here is read
 * from the same discovery and history API an agent uses with its own grant, filtered by caller on the server.
 */

type Catalog = { revision: string; commands: DiscoveredCommand[] };
type ReusableCatalog = { machines: { machine: string; commands: string[]; reported_at: string }[] };
type History = { runs: HostCommandHistoryEntry[] };

const hostApi = {
  catalog: () => request<Catalog>('/host-pilot/commands'),
  history: (filters: { command: string; machine: string; ticket: string }) => request<History>('/host-pilot/history', filters),
};

const chip = 'inline-block rounded border px-1.5 py-0.5 text-xs';
const AVAILABILITY: Record<HostAvailability, { label: string; hint: string; tone: string }> = {
  available: { label: 'Available', hint: 'An eligible machine is online with a free slot', tone: 'border-emerald-600 text-emerald-700' },
  busy: { label: 'Busy', hint: 'An eligible machine is online but every slot is in use', tone: 'border-amber-600 text-amber-700' },
  offline: { label: 'Offline', hint: 'Every eligible machine has stopped polling; requests wait in the queue', tone: 'border-red-600 text-red-700' },
  unconfigured: { label: 'No host configured', hint: 'No enabled machine lists this command', tone: 'border-[var(--rule)] text-[var(--ink-dim)]' },
};
const DELIVERY: Record<HostCommandDelivery, { label: string; tone: string }> = {
  queued: { label: 'Queued', tone: 'border-[var(--rule)] text-[var(--ink-dim)]' },
  claimed: { label: 'Claimed', tone: 'border-sky-600 text-sky-700' },
  running: { label: 'Running', tone: 'border-sky-600 text-sky-700' },
  delivered: { label: 'Delivered', tone: 'border-emerald-600 text-emerald-700' },
  failed: { label: 'Failed', tone: 'border-red-600 text-red-700' },
  reconciling: { label: 'Outcome unknown', tone: 'border-amber-600 text-amber-700' },
};
const PHASE: Record<string, string> = {
  authorization: 'Stopped before launch: permission', preflight: 'Stopped before launch: staging or preflight',
  execution: 'Failed while running', unknown: 'Outcome unknown: needs reconciliation',
};
const short = (value: string | null): string => (value ? value.slice(0, 8) : '—');
const when = (iso: string | null): string => (iso ? ago(iso) : '—');

function Badge({ tone, children, title }: { tone: string; children: string; title?: string }) {
  return <span className={`${chip} ${tone}`} title={title}>{children}</span>;
}

function Hosts({ command }: { command: DiscoveredCommand }) {
  if (!command.hosts.length) return <span className="text-xs text-[var(--ink-faint)]">None</span>;
  return (
    <ul className="space-y-0.5 text-xs">
      {command.hosts.map((h) => (
        <li key={h.id}>
          <span className="font-mono">{h.id}</span>{' '}
          <span className={h.online ? 'text-emerald-700' : 'text-[var(--ink-dim)]'}>{h.online ? 'online' : 'offline'}</span>
          {' · '}{h.freeSlots} of {h.slots} free{' · '}
          <span className="text-[var(--ink-dim)]">{h.lastSeen ? `seen ${ago(h.lastSeen)}` : 'never seen'}</span>
        </li>
      ))}
    </ul>
  );
}

function Grants({ command }: { command: DiscoveredCommand }) {
  if (!command.grantedTo) return <span className="text-xs text-[var(--ink-dim)]">Granted to you</span>;
  if (!command.grantedTo.length) return <span className="text-xs text-amber-700">No agent can request this</span>;
  return <span className="flex flex-wrap gap-1">{command.grantedTo.map((a) => <span key={a} className={`${chip} border-[var(--rule)]`}>{a}</span>)}</span>;
}

function Artifact({ label, a }: { label: string; a: { id: string; bytes: number; sha256: string } | null }) {
  if (!a) return null;
  return <li>{label}: <span className="font-mono">{short(a.id)}</span>, {a.bytes} bytes, sha256 <span className="font-mono" title={a.sha256}>{a.sha256.slice(0, 12)}…</span></li>;
}

function RunDetails({ run }: { run: HostCommandHistoryEntry }) {
  return (
    <details>
      <summary className="cursor-pointer text-xs text-[var(--ink-dim)]">Details</summary>
      <div className="mt-1 space-y-1 text-xs">
        {run.failurePhase && <p className="font-semibold">{PHASE[run.failurePhase]}</p>}
        {run.failureReason && <p data-testid="failure-reason">{run.failureReason}</p>}
        <ul className="space-y-0.5">
          <li>Run <span className="font-mono">{run.id}</span></li>
          <li>Attempt <span className="font-mono">{run.attempt ?? 'not claimed'}</span></li>
          <li>Command revision <span className="font-mono">{short(run.commandRevision)}</span>, policy <span className="font-mono">{short(run.registryRevision)}</span></li>
          <Artifact label="Input" a={run.input} />
          <Artifact label="Output" a={run.output} />
          {run.result && 'count' in run.result && <li>Result: {run.result.count} words</li>}
        </ul>
        <ol className="list-decimal pl-4" aria-label="Log">
          {run.logs.map((l, i) => <li key={i}><span className="text-[var(--ink-dim)]">{ago(l.at)}</span> {l.event}</li>)}
        </ol>
        {run.output && <a className="underline" href={`/api/host-pilot/requests/${run.id}/output`}>Download output</a>}
      </div>
    </details>
  );
}

function waiting(run: HostCommandHistoryEntry, commands: DiscoveredCommand[]): string | null {
  if (run.delivery !== 'queued') return null;
  const availability = commands.find((c) => c.id === run.command)?.availability;
  if (availability === 'offline') return 'Waiting: every eligible host is offline';
  if (availability === 'unconfigured') return 'Waiting: no host configured';
  if (availability === 'busy') return 'Waiting: hosts busy';
  return null;
}

export default function HostCommands() {
  const [command, setCommand] = useState('');
  const [machine, setMachine] = useState('');
  const [ticket, setTicket] = useState('');
  const [delivery, setDelivery] = useState<HostCommandDelivery | ''>('');
  const reusable = useQuery({
    queryKey: ['reusable-commands'],
    queryFn: () => request<ReusableCatalog>('/nodes/reusable-commands'),
    refetchInterval: 15_000,
  });
  const registered = reusable.data?.machines.flatMap(machine =>
    machine.commands.map(name => ({ name, machine: machine.machine, reportedAt: machine.reported_at }))) ?? [];
  const catalog = useQuery({ queryKey: ['host-commands'], queryFn: hostApi.catalog, refetchInterval: 15_000 });
  const history = useQuery({
    queryKey: ['host-history', command, machine, ticket], queryFn: () => hostApi.history({ command, machine, ticket }), refetchInterval: 15_000,
  });
  const commands = catalog.data?.commands ?? [];
  const machines = [...new Set(commands.flatMap((c) => c.hosts.map((h) => h.id)))].sort();
  const runs = (history.data?.runs ?? []).filter((r) => !delivery || r.delivery === delivery);
  const control = 'workspace-field text-sm';

  return (
    <div className="workspace-focus mx-auto max-w-6xl space-y-6 p-[var(--space)]">
      <header>
        <h1 className="workspace-title">Host commands</h1>
        <p className="text-sm text-[var(--ink-dim)]">
          See which machines have registered reusable commands and follow queued command runs.
          Ticket outcomes are on the <Link className="underline" to="/board">board</Link>.
        </p>
      </header>

      <section aria-labelledby="reusable-commands-h">
        <h2 id="reusable-commands-h" className="mb-2 text-sm font-semibold">Reusable commands</h2>
        {reusable.isError && <p role="alert">Could not load reusable commands.</p>}
        {reusable.data && !registered.length && <p>No paired machines have reported reusable commands.</p>}
        {registered.length > 0 && (
          <DataTable label="Reusable commands" phone="cards" className="w-full text-sm">
            <thead><tr><th>Command</th><th>Machine</th><th>Last reported</th></tr></thead>
            <tbody>
              {registered.map(({ name, machine, reportedAt }) => (
                <tr key={machine + ':' + name}><td><code>{name}</code></td><td>{machine}</td><td>{ago(reportedAt)}</td></tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </section>

      <section aria-labelledby="commands-h">
        <h2 id="commands-h" className="mb-2 text-sm font-semibold">Queued commands and availability</h2>
        {catalog.isError && <p role="alert" className="text-sm text-red-700">Could not load commands. The host-pilot module may be off, or your session expired.</p>}
        {catalog.data && !commands.length && (
          <p className="text-sm text-[var(--ink-dim)]">
            No queued commands are configured.
          </p>
        )}
        {commands.length > 0 && (
          <DataTable label="Commands" phone="cards" className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--ink-dim)]"><th>Command</th><th>Availability</th><th>Eligible machines</th><th>Permission</th></tr>
            </thead>
            <tbody>
              {commands.map((c) => (
                <tr key={c.id} data-testid={`command-${c.id}`}>
                  <td><span className="font-mono">{c.id}</span><div className="text-xs text-[var(--ink-dim)]">{c.handler ?? (c.executor?.kind === 'exec' ? 'exec' : c.executor?.handler ?? 'command')}</div></td>
                  <td><Badge tone={AVAILABILITY[c.availability].tone} title={AVAILABILITY[c.availability].hint}>{AVAILABILITY[c.availability].label}</Badge></td>
                  <td><Hosts command={c} /></td>
                  <td><Grants command={c} /></td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
        {catalog.data && <p className="mt-1 text-xs text-[var(--ink-faint)]">Policy revision <span className="font-mono">{short(catalog.data.revision)}</span>. A free slot is advisory until a lease is granted.</p>}
      </section>

      <section aria-labelledby="runs-h">
        <h2 id="runs-h" className="mb-2 text-sm font-semibold">Run history</h2>
        <div className="mb-2 flex flex-wrap gap-2">
          <select aria-label="Command" className={control} value={command} onChange={(e) => setCommand(e.target.value)}>
            <option value="">All commands</option>
            {commands.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}
          </select>
          <select aria-label="Machine" className={control} value={machine} onChange={(e) => setMachine(e.target.value)}>
            <option value="">All machines</option>
            {machines.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <select aria-label="State" className={control} value={delivery} onChange={(e) => setDelivery(e.target.value as HostCommandDelivery | '')}>
            <option value="">All states</option>
            {(Object.keys(DELIVERY) as HostCommandDelivery[]).map((d) => <option key={d} value={d}>{DELIVERY[d].label}</option>)}
          </select>
          <input aria-label="Ticket" className={control} placeholder="Ticket ID" value={ticket} onChange={(e) => setTicket(e.target.value.trim())} />
        </div>
        {history.isError && <p role="alert" className="text-sm text-red-700">Could not load run history.</p>}
        {history.data && !runs.length && <p className="text-sm text-[var(--ink-dim)]">No runs match.</p>}
        {runs.length > 0 && (
          <DataTable label="Run history" phone="scroll" className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--ink-dim)]">
                <th>State</th><th>Command</th><th>Ticket</th><th>Machine</th><th>Attempt</th><th>Requested by</th><th>Submitted</th><th>Started</th><th>Finished</th><th>Details</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} data-testid={`run-${r.id}`} className="align-top">
                  <td>
                    <Badge tone={DELIVERY[r.delivery].tone}>{DELIVERY[r.delivery].label}</Badge>
                    {waiting(r, commands) && <div className="text-xs text-amber-700">{waiting(r, commands)}</div>}
                  </td>
                  <td className="font-mono">{r.command}</td>
                  <td>{r.parentTicket ? <Link className="font-mono underline" to={`/board/${r.parentTicket}`}>{r.parentTicket}</Link> : '—'}</td>
                  <td className="font-mono">{r.machine ?? '—'}</td>
                  <td className="font-mono" title={r.attempt ?? undefined}>{short(r.attempt)}</td>
                  <td>{r.requester}</td>
                  <td title={r.createdAt}>{when(r.createdAt)}</td>
                  <td title={r.startedAt ?? undefined}>{when(r.startedAt)}</td>
                  <td title={r.finishedAt ?? undefined}>{when(r.finishedAt)}</td>
                  <td><RunDetails run={r} /></td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </section>
    </div>
  );
}
