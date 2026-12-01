import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { json, request } from '../lib/http.js';

/**
 * Approve a machine that ran `secondbrain host pair`. The owner is already signed in, so nothing is copied out of
 * dev tools: check the machine and that the code matches the one in the machine's terminal, then approve.
 */
type Lookup = { machine: string; approved: boolean };

export default function HostPair() {
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get('code') ?? '');
  const lookup = useMutation({ mutationFn: () => request<Lookup>('/host-pilot/pair/lookup', undefined, json('POST', { code })) });
  const approve = useMutation({ mutationFn: () => request<{ machine: string }>('/host-pilot/pair/approve', undefined, json('POST', { code })) });
  const error = (lookup.error ?? approve.error) as Error | null;
  const found = lookup.data;
  return (
    <div className="mx-auto max-w-md space-y-4 p-4">
      <h1 className="text-xl font-semibold">Pair a machine</h1>
      <p className="text-sm text-[var(--ink-dim)]">
        Run <span className="font-mono">secondbrain host pair &lt;origin&gt; &lt;machine&gt;</span> on the machine, then enter the code it prints.
        Approve only if the code here matches the one in that terminal.
      </p>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); approve.reset(); lookup.mutate(); }}>
        <input value={code} onChange={e => { setCode(e.target.value.toUpperCase()); lookup.reset(); approve.reset(); }}
          className="w-full rounded border border-[var(--rule)] bg-transparent px-2 py-1 font-mono tracking-widest" placeholder="ABCD-EFGH" maxLength={16} autoFocus />
        <button className="rounded border border-[var(--rule)] px-3 py-1 text-sm" disabled={code.length < 4 || lookup.isPending}>Check</button>
      </form>
      {error && <p className="text-sm text-red-700" role="alert">{error.message}</p>}
      {found && !approve.data && (
        <div className="space-y-2 rounded border border-[var(--rule)] p-3">
          <p className="text-sm">Machine <span className="font-mono">{found.machine}</span> is asking to join this board.</p>
          <button className="rounded border border-emerald-600 px-3 py-1 text-sm text-emerald-700" disabled={approve.isPending} onClick={() => approve.mutate()}>
            Approve {found.machine}
          </button>
        </div>
      )}
      {approve.data && <p className="text-sm text-emerald-700" role="status">Approved {approve.data.machine}. Its terminal finishes pairing within a few seconds.</p>}
    </div>
  );
}
