import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type {
  CapabilityMatrixResponse,
  CredentialProbeStatus,
  DiscoveredCommand,
  HostAvailability,
  HostCommandDelivery,
  HostCommandHistoryEntry,
  MatrixHostReadiness,
  ToolProbeStatus,
} from '@secondbrain/contracts/hosts';
import { json, request } from '../lib/http.js';
import { ago } from '../lib/time.js';
import DataTable from '../components/DataTable.js';
import RegistryApply from './RegistryApply.js';

type TabId = 'matrix' | 'machines' | 'registry' | 'reusable' | 'history';

type Catalog = { revision: string | null; commands: DiscoveredCommand[] };
type LegacyHistory = { runs: HostCommandHistoryEntry[] };

interface NodeJobItem {
  id: string;
  type: string;
  subtype: string;
  source_kind: string;
  source_actor: string;
  card_id: string | null;
  target_machine: string | null;
  state: string;
  approval_mode: string;
  payload: Record<string, unknown>;
  created_at: string;
  latest_attempt_id?: string | null;
  latest_machine_id?: string | null;
  latest_failure_phase?: string | null;
  latest_started_at?: string | null;
  latest_finished_at?: string | null;
  latest_result?: Record<string, unknown> | null;
}

interface NodeItemDetail {
  item: NodeJobItem;
  attempts: Array<{
    id: string;
    machine_id: string;
    generation: number;
    state: string;
    failure_phase: string | null;
    started_at: string | null;
    finished_at: string | null;
    result: Record<string, unknown> | null;
  }>;
  decisions: Array<{
    decision: string;
    note: string | null;
    actor: string;
    decided_at: string;
  }>;
  events?: Array<{
    id: number;
    attempt_id: string;
    at: string;
    kind: string;
    detail: { lines?: string[] } | Record<string, unknown> | null;
  }>;
}

interface PreflightResponse {
  ok: boolean;
  eligibleHosts: string[];
  approvalMode?: 'auto' | 'owner-required';
  blockers: Array<{
    scope: string;
    machineId?: string;
    code: string;
    detail: string;
    credentialRef?: string;
    tool?: string;
  }>;
}

const nodesApi = {
  matrix: () => request<CapabilityMatrixResponse>('/nodes/matrix'),
  catalog: () => request<Catalog>('/nodes/commands'),
  reusable: () => request<{ machines: { machine: string; commands: string[]; reported_at: string }[] }>(
    '/nodes/reusable-commands',
  ),
  items: (params: { state?: string; cardId?: string }) =>
    request<{ items: NodeJobItem[] }>('/nodes/items', params),
  itemDetail: (id: string) => request<NodeItemDetail>(`/nodes/items/${encodeURIComponent(id)}`),
  legacyHistory: (params: { machine?: string; ticket?: string }) =>
    request<LegacyHistory>('/nodes/history', params),
  preflight: (params: Record<string, string | undefined>) =>
    request<PreflightResponse>('/nodes/preflight', params),
  decide: (id: string, decision: 'approved' | 'rejected') =>
    request(`/nodes/items/${encodeURIComponent(id)}/decision`, undefined, json('POST', { decision })),
  cancel: (id: string) =>
    request(`/nodes/items/${encodeURIComponent(id)}/cancel`, undefined, json('POST', {})),
};

const chip = 'inline-block rounded border px-1.5 py-0.5 text-xs';
const control = 'workspace-field text-sm';

const AVAILABILITY: Record<HostAvailability, { label: string; hint: string; tone: string }> = {
  available: { label: 'Available', hint: 'An eligible machine is online with a free slot', tone: 'border-emerald-600 text-emerald-700' },
  busy: { label: 'Busy', hint: 'An eligible machine is online but every slot is in use', tone: 'border-amber-600 text-amber-700' },
  offline: { label: 'Offline', hint: 'Every eligible machine has stopped polling', tone: 'border-red-600 text-red-700' },
  unconfigured: { label: 'No host configured', hint: 'No enabled machine lists this command', tone: 'border-[var(--rule)] text-[var(--ink-dim)]' },
};

const ITEM_STATE_TONE: Record<string, string> = {
  awaiting_approval: 'border-amber-600 text-amber-700',
  queued: 'border-[var(--rule)] text-[var(--ink-dim)]',
  running: 'border-sky-600 text-sky-700',
  succeeded: 'border-emerald-600 text-emerald-700',
  failed: 'border-red-600 text-red-700',
  cancelled: 'border-[var(--rule)] text-[var(--ink-dim)]',
  reconciling: 'border-amber-600 text-amber-700',
};

const DELIVERY: Record<HostCommandDelivery, { label: string; tone: string }> = {
  queued: { label: 'Queued', tone: 'border-[var(--rule)] text-[var(--ink-dim)]' },
  claimed: { label: 'Claimed', tone: 'border-sky-600 text-sky-700' },
  running: { label: 'Running', tone: 'border-sky-600 text-sky-700' },
  delivered: { label: 'Delivered', tone: 'border-emerald-600 text-emerald-700' },
  failed: { label: 'Failed', tone: 'border-red-600 text-red-700' },
  reconciling: { label: 'Outcome unknown', tone: 'border-amber-600 text-amber-700' },
};

const CRED_TONE: Record<CredentialProbeStatus, string> = {
  ready: 'border-emerald-600 text-emerald-700',
  missing: 'border-amber-600 text-amber-700',
  expired: 'border-red-600 text-red-700',
  error: 'border-red-600 text-red-700',
};

const TOOL_TONE: Record<ToolProbeStatus, string> = {
  ok: 'border-emerald-600 text-emerald-700',
  missing: 'border-amber-600 text-amber-700',
  error: 'border-red-600 text-red-700',
};

const short = (value: string | null | undefined): string => (value ? value.slice(0, 8) : '—');
const when = (iso: string | null | undefined): string => (iso ? ago(iso) : '—');

function Badge({ tone, children, title }: { tone: string; children: string; title?: string }) {
  return <span className={`${chip} ${tone}`} title={title}>{children}</span>;
}

function HostReadinessBadge({ host }: { host: MatrixHostReadiness }) {
  if (host.probeStatus === 'disabled') {
    return (
      <Badge tone="border-[var(--rule)] text-[var(--ink-dim)] line-through" title="Command, repository, or required credential is disabled in registry">
        {`${host.machineId} (disabled)`}
      </Badge>
    );
  }
  if (host.probeStatus === 'ready') {
    return (
      <Badge tone="border-emerald-600 text-emerald-700" title={`${host.freeSlots} of ${host.slots} slots free`}>
        {`${host.machineId} (ready · ${host.freeSlots}/${host.slots})`}
      </Badge>
    );
  }
  if (host.probeStatus === 'missing_credentials') {
    return (
      <Badge tone="border-amber-600 text-amber-700" title={`Missing credentials: ${host.missingCredentials.join(', ')}`}>
        {`${host.machineId} (missing ${host.missingCredentials.join(', ')})`}
      </Badge>
    );
  }
  if (host.probeStatus === 'missing_tools') {
    return (
      <Badge tone="border-amber-600 text-amber-700" title={`Missing tools: ${host.missingTools.join(', ')}`}>
        {`${host.machineId} (missing tool: ${host.missingTools.join(', ')})`}
      </Badge>
    );
  }
  if (host.probeStatus === 'offline') {
    return (
      <Badge tone="border-red-600 text-red-700" title="Machine is offline">
        {`${host.machineId} (offline)`}
      </Badge>
    );
  }
  return (
    <Badge tone="border-[var(--rule)] text-[var(--ink-dim)]" title="No probe received yet">
      {`${host.machineId} (unprobed)`}
    </Badge>
  );
}

function ItemDetails({ itemId }: { itemId: string }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({
    queryKey: ['node-item-detail', itemId],
    queryFn: () => nodesApi.itemDetail(itemId),
    enabled: open,
  });

  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-xs text-[var(--ink-dim)]">Details</summary>
      <div className="mt-1 space-y-1 text-xs">
        {detail.isPending && <p className="text-[var(--ink-dim)]">Loading…</p>}
        {detail.isError && <p className="text-red-700">Failed to load item details.</p>}
        {detail.data && (
          <>
            <p>Item <span className="font-mono">{detail.data.item.id}</span> · actor <span className="font-mono">{detail.data.item.source_actor}</span></p>
            {detail.data.attempts.length > 0 && (
              <div>
                <p className="font-semibold">Attempts</p>
                <ul className="space-y-0.5 pl-3">
                  {detail.data.attempts.map(a => (
                    <li key={a.id}>
                      <span className="font-mono">{short(a.id)}</span> g{a.generation} on <span className="font-mono">{a.machine_id}</span>: {a.state}
                      {a.failure_phase ? ` (${a.failure_phase})` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {detail.data.decisions.length > 0 && (
              <div>
                <p className="font-semibold">Decisions</p>
                <ul className="space-y-0.5 pl-3">
                  {detail.data.decisions.map((d, idx) => (
                    <li key={idx}>
                      {d.decision} by {d.actor} ({when(d.decided_at)}){d.note ? `: ${d.note}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(detail.data.events ?? []).length > 0 && (
              <div>
                <p className="font-semibold">Redacted logs</p>
                <ol className="list-decimal space-y-0.5 pl-4 font-mono">
                  {(detail.data.events ?? []).flatMap((ev) => {
                    const lines = Array.isArray((ev.detail as { lines?: unknown })?.lines)
                      ? ((ev.detail as { lines: string[] }).lines)
                      : [JSON.stringify(ev.detail ?? {})];
                    return lines.map((line, i) => (
                      <li key={`${ev.id}-${i}`}>
                        <span className="text-[var(--ink-dim)]">{when(ev.at)}</span> {line}
                      </li>
                    ));
                  })}
                </ol>
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}

function PreflightForm({ personas, machines }: { personas: string[]; machines: string[] }) {
  const [persona, setPersona] = useState('');
  const [type, setType] = useState<'command' | 'ticket'>('command');
  const [subtype, setSubtype] = useState('');
  const [environment, setEnvironment] = useState('');
  const [repo, setRepo] = useState('');
  const [targetMachine, setTargetMachine] = useState('');

  const check = useMutation({
    mutationFn: () =>
      nodesApi.preflight({
        persona: persona || undefined,
        type,
        subtype: subtype.trim(),
        environment: environment.trim() || undefined,
        repo: repo.trim() || undefined,
        targetMachine: targetMachine || undefined,
      }),
  });

  return (
    <section className="space-y-2 rounded border border-[var(--rule)] p-3" aria-labelledby="preflight-h">
      <h3 id="preflight-h" className="text-sm font-semibold">Preflight check</h3>
      <p className="text-xs text-[var(--ink-dim)]">
        Verify persona grants, machine capabilities, and live tool/credential probes before assigning work.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Preflight persona" className={control} value={persona} onChange={(e) => setPersona(e.target.value)}>
          <option value="">Any persona</option>
          {personas.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        <select aria-label="Preflight type" className={control} value={type} onChange={(e) => setType(e.target.value as 'command' | 'ticket')}>
          <option value="command">command</option>
          <option value="ticket">ticket</option>
        </select>
        <input
          aria-label="Preflight subtype"
          className={control}
          placeholder="command or task kind (e.g. vault-write)"
          value={subtype}
          onChange={(e) => setSubtype(e.target.value)}
        />
        <input
          aria-label="Preflight environment"
          className={control}
          placeholder="environment (optional)"
          value={environment}
          onChange={(e) => setEnvironment(e.target.value)}
        />
        <input
          aria-label="Preflight repo"
          className={control}
          placeholder="repo (optional)"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
        />
        <select aria-label="Preflight target machine" className={control} value={targetMachine} onChange={(e) => setTargetMachine(e.target.value)}>
          <option value="">Any machine</option>
          {machines.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
        <button
          type="button"
          className="workspace-control text-sm"
          disabled={!subtype.trim() || check.isPending}
          onClick={() => check.mutate()}
        >
          {check.isPending ? 'Checking…' : 'Run preflight'}
        </button>
      </div>
      {check.isError && <p role="alert" className="text-xs text-red-700">{(check.error as Error).message}</p>}
      {check.data && (
        <div className="space-y-1 text-xs" data-testid="preflight-result">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={check.data.ok ? 'border-emerald-600 text-emerald-700' : 'border-red-600 text-red-700'}>
              {check.data.ok ? 'Ready' : 'Blocked'}
            </Badge>
            {check.data.approvalMode && (
              <Badge tone={check.data.approvalMode === 'owner-required' ? 'border-amber-600 text-amber-700' : 'border-[var(--rule)] text-[var(--ink-dim)]'}>
                {check.data.approvalMode}
              </Badge>
            )}
            <span>
              Eligible hosts: {check.data.eligibleHosts.length ? check.data.eligibleHosts.join(', ') : 'none'}
            </span>
          </div>
          {check.data.blockers.length > 0 && (
            <ul className="list-disc pl-4 text-amber-700">
              {check.data.blockers.map((b, i) => (
                <li key={i}>
                  <span className="font-mono">{b.code}</span>
                  {b.machineId ? ` [${b.machineId}]` : ''}: {b.detail}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export default function Hosts() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<TabId>('matrix');
  const [personaFilter, setPersonaFilter] = useState('');
  const [workFilter, setWorkFilter] = useState('');

  // History filters
  const [cardFilter, setCardFilter] = useState('');
  const [historyPersona, setHistoryPersona] = useState('');
  const [historyMachine, setHistoryMachine] = useState('');
  const [historyState, setHistoryState] = useState('');
  const [groupByCard, setGroupByCard] = useState(false);

  const matrix = useQuery({
    queryKey: ['nodes-matrix'],
    queryFn: nodesApi.matrix,
    refetchInterval: 15_000,
  });
  const catalog = useQuery({
    queryKey: ['host-commands'],
    queryFn: nodesApi.catalog,
    refetchInterval: 15_000,
  });
  const reusable = useQuery({
    queryKey: ['reusable-commands'],
    queryFn: nodesApi.reusable,
    enabled: tab === 'reusable',
    refetchInterval: 15_000,
  });
  const registered = reusable.data?.machines.flatMap(machine =>
    machine.commands.map(name => ({ name, machine: machine.machine, reportedAt: machine.reported_at }))) ?? [];
  const itemsQuery = useQuery({
    queryKey: ['nodes-items', historyState, cardFilter],
    queryFn: () => nodesApi.items({ state: historyState || undefined, cardId: cardFilter || undefined }),
    refetchInterval: 15_000,
    enabled: tab === 'history',
  });
  const legacyQuery = useQuery({
    queryKey: ['nodes-legacy-history', historyMachine, cardFilter],
    queryFn: () => nodesApi.legacyHistory({ machine: historyMachine || undefined, ticket: cardFilter || undefined }),
    refetchInterval: 15_000,
    enabled: tab === 'history',
  });

  const decideMutation = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approved' | 'rejected' }) => nodesApi.decide(id, decision),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['nodes-items'] }); },
  });
  const cancelMutation = useMutation({
    mutationFn: (id: string) => nodesApi.cancel(id),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['nodes-items'] }); },
  });

  const personas = matrix.data?.personas ?? [];
  const machines = matrix.data?.machines ?? [];
  const credentials = matrix.data?.credentials ?? [];
  const commands = catalog.data?.commands ?? [];

  const matrixRows = useMemo(() => {
    const q = workFilter.trim().toLowerCase();
    return personas
      .filter(p => !personaFilter || p.id === personaFilter)
      .flatMap(p =>
        p.entries
          .filter(e => !q || e.label.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || (e.scope ?? '').toLowerCase().includes(q))
          .map(entry => ({ persona: p, entry })),
      );
  }, [personas, personaFilter, workFilter]);

  const filteredItems = useMemo(() => {
    const pFilter = historyPersona.trim().toLowerCase();
    const mFilter = historyMachine.trim().toLowerCase();
    return (itemsQuery.data?.items ?? []).filter(item => {
      const itemPersona = String((item.payload as { persona?: unknown })?.persona ?? item.source_actor ?? '').toLowerCase();
      const itemMachine = String(item.latest_machine_id ?? item.target_machine ?? '').toLowerCase();
      if (pFilter && !itemPersona.includes(pFilter)) return false;
      if (mFilter && !itemMachine.includes(mFilter)) return false;
      return true;
    });
  }, [itemsQuery.data?.items, historyPersona, historyMachine]);

  const groupedItems = useMemo(() => {
    const groups = new Map<string, NodeJobItem[]>();
    for (const item of filteredItems) {
      const key = item.card_id ?? 'unattached';
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [filteredItems]);

  const legacyRuns = (legacyQuery.data?.runs ?? []).filter(
    r => !historyState || r.state === historyState || r.delivery === historyState,
  );

  const tabs: Array<{ id: TabId; label: string }> = [
    { id: 'matrix', label: 'Persona & Capability Matrix' },
    { id: 'machines', label: 'Machines & Readiness' },
    { id: 'registry', label: 'Registry & Commands' },
    { id: 'reusable', label: 'Reusable Commands' },
    { id: 'history', label: 'Unified Run History' },
  ];

  return (
    <div className="workspace-focus mx-auto max-w-6xl space-y-5 p-[var(--space)]">
      <header className="space-y-1">
        <h1 className="workspace-title">Hosts &amp; Capability Matrix</h1>
        <p className="text-sm text-[var(--ink-dim)]">
          Inspect persona grants, machine tool and credential readiness, apply registry revisions, and monitor unified runs.
          Board tickets live on the <Link className="underline" to="/board">board</Link>.
        </p>
      </header>

      <nav className="flex flex-wrap gap-1 border-b border-[var(--rule)] pb-2" role="tablist" aria-label="Hosts sections">
        {tabs.map(t => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`rounded px-3 py-1.5 text-sm ${
              tab === t.id
                ? 'bg-[var(--paper-sunk)] font-semibold text-[var(--ink)]'
                : 'text-[var(--ink-dim)] hover:text-[var(--ink)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'matrix' && (
        <section className="space-y-4" aria-labelledby="matrix-h">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="matrix-h" className="text-sm font-semibold">Persona &amp; Capability Matrix</h2>
            {matrix.data?.revision && (
              <span className="text-xs text-[var(--ink-faint)]">
                Policy revision <span className="font-mono">{short(matrix.data.revision)}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <select aria-label="Filter persona" className={control} value={personaFilter} onChange={(e) => setPersonaFilter(e.target.value)}>
              <option value="">All personas</option>
              {personas.map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
            </select>
            <input
              aria-label="Filter work or command"
              className={control}
              placeholder="Filter work, command, or scope…"
              value={workFilter}
              onChange={(e) => setWorkFilter(e.target.value)}
            />
          </div>

          {matrix.isError && <p role="alert" className="text-sm text-red-700">Could not load capability matrix.</p>}
          {matrix.data && matrixRows.length === 0 && (
            <p className="text-sm text-[var(--ink-dim)]">
              No persona grants match. Apply your host registry in the Registry &amp; Commands tab to populate this matrix.
            </p>
          )}

          {matrixRows.length > 0 && (
            <DataTable label="Persona capability matrix" phone="scroll" className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-[var(--ink-dim)]">
                  <th>Persona</th>
                  <th>Work / Command</th>
                  <th>Repo / Vault Scope</th>
                  <th>Environment</th>
                  <th>Required Tools</th>
                  <th>Required credentialRefs</th>
                  <th>Approval</th>
                  <th>Live Eligible Hosts</th>
                </tr>
              </thead>
              <tbody>
                {matrixRows.map(({ persona, entry }) => (
                  <tr key={`${persona.id}:${entry.kind}:${entry.id}`} className="align-top">
                    <td className="font-mono">{persona.id}</td>
                    <td>
                      <span className="font-mono">{entry.label}</span>
                      <div className="text-xs text-[var(--ink-dim)]">{entry.kind}</div>
                    </td>
                    <td className="font-mono text-xs">{entry.scope ?? '—'}</td>
                    <td className="font-mono text-xs">{entry.environment ?? '—'}</td>
                    <td>
                      {entry.requiredTools.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {entry.requiredTools.map(t => <span key={t} className={`${chip} border-[var(--rule)] font-mono`}>{t}</span>)}
                        </div>
                      ) : <span className="text-xs text-[var(--ink-dim)]">—</span>}
                    </td>
                    <td>
                      {entry.requiredCredentialRefs.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {entry.requiredCredentialRefs.map(c => <span key={c} className={`${chip} border-[var(--rule)] font-mono`}>{c}</span>)}
                        </div>
                      ) : <span className="text-xs text-[var(--ink-dim)]">—</span>}
                    </td>
                    <td>
                      <Badge tone={entry.approval === 'owner-required' ? 'border-amber-600 text-amber-700' : 'border-[var(--rule)] text-[var(--ink-dim)]'}>
                        {entry.approval}
                      </Badge>
                    </td>
                    <td>
                      {entry.eligibleHosts.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {entry.eligibleHosts.map(h => <HostReadinessBadge key={h.machineId} host={h} />)}
                        </div>
                      ) : <span className="text-xs text-red-700">No eligible host</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}

          <PreflightForm
            personas={personas.map(p => p.id)}
            machines={machines.filter(m => m.enabled).map(m => m.id)}
          />
        </section>
      )}

      {tab === 'machines' && (
        <section className="space-y-3" aria-labelledby="machines-h">
          <h2 id="machines-h" className="text-sm font-semibold">Machines &amp; Readiness</h2>
          {matrix.isError && <p role="alert" className="text-sm text-red-700">Could not load machines.</p>}
          {matrix.data && machines.length === 0 && (
            <p className="text-sm text-[var(--ink-dim)]">No machines are configured in the applied registry.</p>
          )}
          {machines.length > 0 && (
            <DataTable label="Machines readiness" phone="scroll" className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-[var(--ink-dim)]">
                  <th>Machine</th>
                  <th>Status</th>
                  <th>Slots</th>
                  <th>Last Seen</th>
                  <th>Runtimes / Kinds</th>
                  <th>Probed Tools</th>
                  <th>Probed credentialRefs</th>
                </tr>
              </thead>
              <tbody>
                {machines.map(m => (
                  <tr key={m.id} className="align-top" data-testid={`machine-${m.id}`}>
                    <td>
                      <span className="font-mono">{m.id}</span>
                      {!m.enabled && <div className="text-xs text-[var(--ink-dim)]">disabled</div>}
                    </td>
                    <td>
                      <Badge tone={m.online ? 'border-emerald-600 text-emerald-700' : 'border-red-600 text-red-700'}>
                        {m.online ? 'Online' : 'Offline'}
                      </Badge>
                    </td>
                    <td className="font-mono text-xs">{m.freeSlots} / {m.slots}</td>
                    <td className="text-xs text-[var(--ink-dim)]">{when(m.lastSeen)}</td>
                    <td className="text-xs">
                      <div>{m.runtimes.length ? m.runtimes.join(', ') : '—'}</div>
                      <div className="text-[var(--ink-dim)]">{m.taskKinds.length ? m.taskKinds.join(', ') : 'commands only'}</div>
                    </td>
                    <td>
                      {m.probe && Object.keys(m.probe.tools).length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(m.probe.tools).map(([tool, status]) => (
                            <Badge key={tool} tone={TOOL_TONE[status] ?? 'border-[var(--rule)]'}>
                              {`${tool}: ${status}`}
                            </Badge>
                          ))}
                        </div>
                      ) : m.tools.length > 0 ? (
                        <span className="text-xs text-[var(--ink-dim)]">Declared: {m.tools.join(', ')} (unprobed)</span>
                      ) : (
                        <span className="text-xs text-[var(--ink-dim)]">—</span>
                      )}
                    </td>
                    <td>
                      {m.probe && Object.keys(m.probe.credentials).length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(m.probe.credentials).map(([cred, status]) => (
                            <Badge key={cred} tone={CRED_TONE[status] ?? 'border-[var(--rule)]'}>
                              {`${cred}: ${status}`}
                            </Badge>
                          ))}
                        </div>
                      ) : m.credentialRefs.length > 0 ? (
                        <span className="text-xs text-[var(--ink-dim)]">Declared: {m.credentialRefs.join(', ')} (unprobed)</span>
                      ) : (
                        <span className="text-xs text-[var(--ink-dim)]">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}
        </section>
      )}

      {tab === 'registry' && (
        <div className="space-y-6">
          <RegistryApply />

          <section aria-labelledby="commands-catalog-h" className="space-y-2">
            <h2 id="commands-catalog-h" className="text-sm font-semibold">Command catalog</h2>
            {catalog.isError && <p role="alert" className="text-sm text-red-700">Could not load commands.</p>}
            {catalog.data && commands.length === 0 && (
              <p className="text-sm text-[var(--ink-dim)]">
                No commands are applied yet. Preview and apply the registry above.
              </p>
            )}
            {commands.length > 0 && (
              <DataTable label="Commands" phone="cards" className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-[var(--ink-dim)]">
                    <th>Command</th>
                    <th>Availability</th>
                    <th>Eligible machines</th>
                    <th>Permission</th>
                  </tr>
                </thead>
                <tbody>
                  {commands.map(c => (
                    <tr key={c.id} data-testid={`command-${c.id}`}>
                      <td>
                        <span className="font-mono">{c.id}</span>
                        <div className="text-xs text-[var(--ink-dim)]">
                          {c.handler ?? (c.executor?.kind === 'exec' ? 'exec' : c.executor?.handler ?? 'command')}
                        </div>
                      </td>
                      <td>
                        <Badge tone={AVAILABILITY[c.availability].tone} title={AVAILABILITY[c.availability].hint}>
                          {AVAILABILITY[c.availability].label}
                        </Badge>
                      </td>
                      <td>
                        {c.hosts.length === 0 ? (
                          <span className="text-xs text-[var(--ink-faint)]">None</span>
                        ) : (
                          <ul className="space-y-0.5 text-xs">
                            {c.hosts.map(h => (
                              <li key={h.id}>
                                <span className="font-mono">{h.id}</span>{' '}
                                <span className={h.online ? 'text-emerald-700' : 'text-[var(--ink-dim)]'}>
                                  {h.online ? 'online' : 'offline'}
                                </span>
                                {' · '}{h.freeSlots} of {h.slots} free
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td>
                        {c.grantedTo && c.grantedTo.length > 0 ? (
                          <span className="flex flex-wrap gap-1">
                            {c.grantedTo.map(a => <span key={a} className={`${chip} border-[var(--rule)]`}>{a}</span>)}
                          </span>
                        ) : (
                          <span className="text-xs text-amber-700">No agent granted</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
          </section>

          <section aria-labelledby="credentials-catalog-h" className="space-y-2">
            <h2 id="credentials-catalog-h" className="text-sm font-semibold">Credentials &amp; Accounts</h2>
            {matrix.isError && <p role="alert" className="text-sm text-red-700">Could not load credentials catalog.</p>}
            {matrix.data && credentials.length === 0 && (
              <p className="text-sm text-[var(--ink-dim)]">
                No credentials catalog entries are configured in .agents/org/config/credentials.yaml.
              </p>
            )}
            {credentials.length > 0 && (
              <DataTable label="Credentials and accounts" phone="scroll" className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-[var(--ink-dim)]">
                    <th>Credential</th>
                    <th>Kind</th>
                    <th>Account</th>
                    <th>Channels</th>
                    <th>Status</th>
                    <th>Host Probes</th>
                  </tr>
                </thead>
                <tbody>
                  {credentials.map(cred => (
                    <tr key={cred.id} className="align-top" data-testid={`credential-${cred.id}`}>
                      <td>
                        <span className="font-mono">{cred.id}</span>
                        {cred.description && (
                          <div className="text-xs text-[var(--ink-dim)]">{cred.description}</div>
                        )}
                      </td>
                      <td className="font-mono text-xs">{cred.kind}</td>
                      <td className="font-mono text-xs">{cred.account ?? '—'}</td>
                      <td>
                        {cred.channels && cred.channels.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {cred.channels.map(ch => (
                              <span key={ch} className={`${chip} border-[var(--rule)] font-mono`}>{ch}</span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-[var(--ink-dim)]">—</span>
                        )}
                      </td>
                      <td>
                        <Badge tone={cred.enabled ? 'border-emerald-600 text-emerald-700' : 'border-red-600 text-red-700'}>
                          {cred.enabled ? 'Active' : 'Disabled'}
                        </Badge>
                      </td>
                      <td>
                        {cred.hosts.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {cred.hosts.map(h => (
                              <Badge
                                key={h.id}
                                tone={h.status === 'unprobed'
                                  ? 'border-[var(--rule)] text-[var(--ink-dim)]'
                                  : (CRED_TONE[h.status] ?? 'border-[var(--rule)]')}
                              >
                                {`${h.id}: ${h.status}`}
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-[var(--ink-dim)]">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
          </section>
        </div>
      )}

      {tab === 'reusable' && (
        <section aria-labelledby="reusable-commands-h" className="space-y-2">
          <h2 id="reusable-commands-h" className="text-sm font-semibold">Reusable commands</h2>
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
      )}

      {tab === 'history' && (
        <section className="space-y-4" aria-labelledby="unified-history-h">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="unified-history-h" className="text-sm font-semibold">Unified Run History &amp; Card Lineage</h2>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={groupByCard} onChange={(e) => setGroupByCard(e.target.checked)} />
              Group by cardId
            </label>
          </div>

          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Filter cardId"
              className={control}
              placeholder="Card ID (e.g. t_...)"
              value={cardFilter}
              onChange={(e) => setCardFilter(e.target.value.trim())}
            />
            <input
              aria-label="Filter persona"
              className={control}
              placeholder="Persona"
              value={historyPersona}
              onChange={(e) => setHistoryPersona(e.target.value)}
            />
            <input
              aria-label="Filter machine"
              className={control}
              placeholder="Machine"
              value={historyMachine}
              onChange={(e) => setHistoryMachine(e.target.value)}
            />
            <select aria-label="Filter state" className={control} value={historyState} onChange={(e) => setHistoryState(e.target.value)}>
              <option value="">All states</option>
              <option value="awaiting_approval">awaiting_approval</option>
              <option value="queued">queued</option>
              <option value="running">running</option>
              <option value="succeeded">succeeded</option>
              <option value="failed">failed</option>
              <option value="cancelled">cancelled</option>
              <option value="reconciling">reconciling</option>
            </select>
          </div>

          {itemsQuery.isError && <p role="alert" className="text-sm text-red-700">Could not load unified queue items.</p>}
          {itemsQuery.data && filteredItems.length === 0 && (
            <p className="text-sm text-[var(--ink-dim)]">No unified queue items match.</p>
          )}

          {filteredItems.length > 0 && !groupByCard && (
            <DataTable label="Unified queue items" phone="scroll" className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-[var(--ink-dim)]">
                  <th>State</th>
                  <th>Work</th>
                  <th>Card</th>
                  <th>Persona</th>
                  <th>Machine</th>
                  <th>Submitted</th>
                  <th>Actions</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map(item => (
                  <tr key={item.id} className="align-top" data-testid={`item-${item.id}`}>
                    <td className="space-y-1">
                      <div>
                        <Badge tone={ITEM_STATE_TONE[item.state] ?? 'border-[var(--rule)]'}>{item.state}</Badge>
                      </div>
                      {item.latest_failure_phase && (
                        <div>
                          <Badge tone="border-red-600 text-red-700">{item.latest_failure_phase}</Badge>
                        </div>
                      )}
                    </td>
                    <td className="font-mono text-xs">{item.type}:{item.subtype}</td>
                    <td>
                      {item.card_id ? (
                        <Link className="font-mono text-xs underline" to={`/board/${item.card_id}`}>{item.card_id}</Link>
                      ) : '—'}
                    </td>
                    <td className="font-mono text-xs">
                      {String((item.payload as { persona?: unknown })?.persona ?? item.source_actor)}
                    </td>
                    <td className="font-mono text-xs">{item.latest_machine_id ?? item.target_machine ?? '—'}</td>
                    <td className="text-xs text-[var(--ink-dim)]" title={item.created_at}>{when(item.created_at)}</td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        {item.state === 'awaiting_approval' && (
                          <>
                            <button
                              type="button"
                              className="rounded border border-emerald-600 px-1.5 py-0.5 text-xs text-emerald-700"
                              disabled={decideMutation.isPending}
                              onClick={() => decideMutation.mutate({ id: item.id, decision: 'approved' })}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              className="rounded border border-red-600 px-1.5 py-0.5 text-xs text-red-700"
                              disabled={decideMutation.isPending}
                              onClick={() => decideMutation.mutate({ id: item.id, decision: 'rejected' })}
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {['awaiting_approval', 'queued', 'running'].includes(item.state) && (
                          <button
                            type="button"
                            className="rounded border border-[var(--rule)] px-1.5 py-0.5 text-xs"
                            disabled={cancelMutation.isPending}
                            onClick={() => cancelMutation.mutate(item.id)}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </td>
                    <td><ItemDetails itemId={item.id} /></td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}

          {filteredItems.length > 0 && groupByCard && (
            <div className="space-y-3">
              {groupedItems.map(([cardKey, group]) => (
                <div key={cardKey} className="rounded border border-[var(--rule)] p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="font-mono text-xs font-semibold">
                      {cardKey === 'unattached' ? 'Unattached runs' : (
                        <Link className="underline" to={`/board/${cardKey}`}>{cardKey}</Link>
                      )}
                    </h3>
                    <span className="text-xs text-[var(--ink-dim)]">{group.length} item(s)</span>
                  </div>
                  <ul className="space-y-1 text-xs">
                    {group.map(item => (
                      <li key={item.id} className="flex flex-wrap items-center gap-2">
                        <Badge tone={ITEM_STATE_TONE[item.state] ?? 'border-[var(--rule)]'}>{item.state}</Badge>
                        {item.latest_failure_phase && <Badge tone="border-red-600 text-red-700">{item.latest_failure_phase}</Badge>}
                        <span className="font-mono">{item.type}:{item.subtype}</span>
                        <span className="text-[var(--ink-dim)]">
                          ({String((item.payload as { persona?: unknown })?.persona ?? item.source_actor)}@{item.latest_machine_id ?? item.target_machine ?? 'any'})
                        </span>
                        <span className="text-[var(--ink-dim)]">{when(item.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {legacyRuns.length > 0 && (
            <details className="pt-2">
              <summary className="cursor-pointer text-xs font-semibold text-[var(--ink-dim)]">
                Legacy command runs ({legacyRuns.length})
              </summary>
              <div className="mt-2">
                <DataTable label="Legacy command runs" phone="scroll" className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-[var(--ink-dim)]">
                      <th>State</th>
                      <th>Command</th>
                      <th>Ticket</th>
                      <th>Machine</th>
                      <th>Requester</th>
                      <th>Submitted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {legacyRuns.map(r => (
                      <tr key={r.id}>
                        <td><Badge tone={DELIVERY[r.delivery].tone}>{DELIVERY[r.delivery].label}</Badge></td>
                        <td className="font-mono text-xs">{r.command}</td>
                        <td>{r.parentTicket ? <Link className="font-mono text-xs underline" to={`/board/${r.parentTicket}`}>{r.parentTicket}</Link> : '—'}</td>
                        <td className="font-mono text-xs">{r.machine ?? '—'}</td>
                        <td className="text-xs">{r.requester}</td>
                        <td className="text-xs text-[var(--ink-dim)]">{when(r.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              </div>
            </details>
          )}
        </section>
      )}
    </div>
  );
}
