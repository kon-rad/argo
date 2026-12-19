import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { AddonPage as AddonPageData } from '@secondbrain/contracts/addons';
import { request } from '../lib/http.js';

export default function AddonPage({ id }: { id: string }) {
  const page = useQuery({
    queryKey: ['addon', id],
    queryFn: () => request<AddonPageData>(`/addons/${encodeURIComponent(id)}`),
    retry: false,
  });
  return (
    <section className="mx-auto h-full max-w-3xl overflow-y-auto p-4">
      {page.isPending && <p role="status">Loading add-on…</p>}
      {page.isError && <p role="alert">{page.error.message}</p>}
      {page.data && (
        <>
          <h1 className="mb-4 text-2xl font-semibold">{page.data.title}</h1>
          {page.data.items.length ? (
            <ul className="divide-y divide-[var(--rule)] rounded border border-[var(--rule)]">
              {page.data.items.map((item, index) => (
                <li key={item.cardId ?? index} className="break-words p-3">
                  {item.cardId ? <Link className="underline" to={`/board/${item.cardId}`}>{item.label}</Link> : item.label}
                  {item.detail && <p className="text-sm text-[var(--ink-dim)]">{item.detail}</p>}
                </li>
              ))}
            </ul>
          ) : <p>No items.</p>}
        </>
      )}
    </section>
  );
}
