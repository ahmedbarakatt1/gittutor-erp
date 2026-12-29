'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useHydrated } from './use-hydrated';

export function HomeNavigation({ label, menu, account, children }: {
  label: string; menu: string; account: ReactNode; children: ReactNode;
}) {
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!nav.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  return <nav ref={nav} aria-label={label} data-compact={hydrated}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (open && event.key === 'Escape') {
        setOpen(false);
        toggle.current?.focus();
      }
    }}>
    <button ref={toggle} type="button" className="menu-toggle" aria-expanded={open}
      aria-controls="home-links" onClick={() => setOpen(!open)}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="2">
        <path d={open ? 'M4 4l12 12M4 16 16 4' : 'M2 5h16M2 10h16M2 15h16'} />
      </svg>{menu}
    </button>
    <div id="home-links" data-open={open} onClick={event => {
      if ((event.target as Element).closest('a')) setOpen(false);
    }}>{children}</div>
    {account}
  </nav>;
}
