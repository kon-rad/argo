import { useMutation, useQueryClient } from '@tanstack/react-query';
import { json, request } from '../lib/http.js';

/**
 * Load the machine and command YAML into the running server. Two steps on purpose: preview reads the files and
 * returns a diff plus revisions; apply sends those revisions back, so exactly the reviewed change is applied and
 * the server refuses (409) if either the files or the active registry moved in between.
 */
type Change = { section: string; id: string; kind: 'added' | 'changed' | 'removed'; before: unknown; after: unknown };
type Preview = { baseRevision: string | null; revision: string; changes: Change[] };

const tone = { added: 'text-emerald-700', changed: 'text-amber-700', removed: 'text-red-700' } as const;
const button = 'rounded border border-[var(--rule)] px-3 py-1 text-sm';

function summary(change: Change) {
  const record = (change.after ?? change.before) as Record<string, unknown> | null;
  const bits: string[] = [];
  if (record && 'enabled' in record) bits.push(record.enabled ? 'enabled' : 'disabled');
  if (record && Array.isArray(record.commands)) bits.push('commands: ' + (record.commands.join(', ') || 'none'));
  return bits.join('; ');
}

export default function RegistryApply() {
  const qc = useQueryClient();
  const preview = useMutation({ mutationFn: () => request<Preview>('/host-pilot/registry/preview', undefined, json('POST', {})) });
  const apply = useMutation({
    mutationFn: (p: Preview) => request<{ revision: string }>('/host-pilot/registry/apply', undefined, json('POST', { baseRevision: p.baseRevision, revision: p.revision })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['host-commands'] });
      void qc.invalidateQueries({ queryKey: ['nodes-matrix'] });
    },
  });
  const plan = preview.data;
  const error = (preview.error ?? apply.error) as Error | null;
  return (
    <section aria-labelledby="registry-h" className="space-y-2">
      <h2 id="registry-h" className="text-sm font-semibold">Registry</h2>
      <p className="text-sm text-[var(--ink-dim)]">
        Machines and commands come from the YAML in your vault. The server uses them only after you apply them here.
      </p>
      <button className={button} disabled={preview.isPending} onClick={() => { apply.reset(); preview.mutate(); }}>Check for changes</button>
      {error && <p role="alert" className="text-sm text-red-700">{error.message}</p>}
      {plan && !apply.data && (
        <div className="space-y-2 rounded border border-[var(--rule)] p-3">
          {plan.changes.length === 0
            ? <p className="text-sm">The applied registry already matches your files.</p>
            : <ul className="space-y-1 text-sm" data-testid="registry-changes">
                {plan.changes.map(c => (
                  <li key={c.section + ':' + c.id}>
                    <span className={tone[c.kind]}>{c.kind}</span> {c.section.replace(/s$/, '')} <span className="font-mono">{c.id}</span>
                    {summary(c) && <span className="text-[var(--ink-dim)]"> ({summary(c)})</span>}
                  </li>
                ))}
              </ul>}
          {plan.changes.length > 0 && (
            <button className={button + ' border-emerald-600 text-emerald-700'} disabled={apply.isPending} onClick={() => apply.mutate(plan)}>
              Apply {plan.changes.length} {plan.changes.length === 1 ? 'change' : 'changes'}
            </button>
          )}
        </div>
      )}
      {apply.data && <p role="status" className="text-sm text-emerald-700">Applied. Machines can now pair.</p>}
    </section>
  );
}
