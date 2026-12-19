import { useEffect, useId, useRef, useState } from 'react';
import { Link, matchPath, useLocation } from 'react-router-dom';

/** A page link, or an action (the chat panel) that opens in place instead of navigating. `also` lists other paths the same page answers. */
export type NavItem =
  | { to: string; label: string; end?: boolean; also?: string[]; onSelect?: never }
  | { to?: never; label: string; onSelect: () => void; end?: never; also?: never };

/** The key a list renders an item under: its path, else its label. */
export const itemKey = (i: NavItem): string => i.to ?? i.label;

/** The page link the path is on: the longest pattern that matches, so a Docs folder wins over Browse. */
export function currentItem(sections: [string, NavItem[]][], pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  let length = -1;
  for (const [, items] of sections) {
    for (const i of items) {
      if (i.to === undefined) continue;
      for (const path of [i.to, ...(i.also ?? [])]) {
        if (path.length <= length || matchPath({ path, end: path === i.to ? (i.end ?? false) : true }, pathname) === null) continue;
        best = i;
        length = path.length;
      }
    }
  }
  return best;
}

/** One header menu: a button that opens a list of page links. Closes on Escape, outside click and navigation. */
export default function NavMenu({ label, items, current }: { label: string; items: NavItem[]; current: NavItem | undefined }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const location = useLocation();
  const active = current !== undefined && items.includes(current);

  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      if (ref.current?.contains(document.activeElement)) trigger.current?.focus();
    };
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        data-active={active}
        onClick={() => setOpen((o) => !o)}
        className="app-nav-trigger"
      >
        {label} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div id={menuId} role="menu"
          className="app-nav-menu">
          {items.map((i) =>
            i.to === undefined ? (
              <button key={itemKey(i)} type="button" role="menuitem" onClick={() => { setOpen(false); i.onSelect(); }}
                className="app-nav-item">
                {i.label}
              </button>
            ) : (
              <Link key={itemKey(i)} to={i.to} role="menuitem" aria-current={i === current ? 'page' : undefined}
                onClick={() => setOpen(false)} className="app-nav-item">
                {i.label}
              </Link>
            ),
          )}
        </div>
      )}
    </div>
  );
}
