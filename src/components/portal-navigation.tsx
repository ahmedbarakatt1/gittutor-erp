'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { staffText } from '@/locales/ar-staff';
import { authCopy } from '@/locales/auth';
import { useSiteLanguage } from './site-language';
import { useStaffText } from './ar-staff-label';
import styles from './portal-navigation.module.css';

export type NavigationGroup = { label: string; links: { href: string; label: string }[] };

const filterCopy = {
  en: { label: 'Find a page', clear: 'Clear search', matches: 'Matching pages', empty: 'No pages found. Try another name.' },
  ar: { label: 'ابحث عن صفحة', clear: 'مسح البحث', matches: 'الصفحات المطابقة', empty: 'لا توجد صفحات مطابقة. جرّب اسمًا آخر.' },
};

function searchText(value: string) {
  return value.normalize('NFKD').replace(/[\p{M}ـ]/gu, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function filterNavigation(groups: NavigationGroup[], query: string): NavigationGroup[] {
  const term = searchText(query);
  if (!term) return groups;
  const matches = (label: string) => searchText(label).includes(term) || searchText(staffText('ar', label)).includes(term);
  return groups.flatMap(group => {
    const links = group.links.filter(link => matches(link.label));
    // Prefer page names when a section and one of its links share an Arabic label.
    if (links.length) return [{ ...group, links }];
    return matches(group.label) ? [group] : [];
  });
}

export function PortalNavigation({ groups, workspace, activePath, searchable = false }: {
  groups: NavigationGroup[]; workspace: string; activePath: string; searchable?: boolean;
}) {
  const t = useStaffText();
  const language = useSiteLanguage();
  const copy = filterCopy[language];
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const active = groups.flatMap(group => group.links).find(link => link.href === activePath);
  const visible = filterNavigation(groups, query);
  const count = visible.reduce((sum, group) => sum + group.links.length, 0);

  useEffect(() => {
    // Keep the menu in view without scrolling the page or stealing focus.
    const menu = list.current;
    if (!menu) return;
    const current = menu.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
    menu.scrollTop = !query && current && current.offsetTop + current.offsetHeight > menu.clientHeight
      ? current.offsetTop - menu.clientHeight / 2 : 0;
  }, [activePath, open, query]);

  function clearSearch() {
    setQuery('');
    search.current?.focus();
  }

  function closeMenu() {
    setQuery('');
    setOpen(false);
  }

  function handleKey(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape') {
      if (query) {
        event.preventDefault();
        clearSearch();
      } else if (open && trigger.current?.offsetWidth) {
        event.preventDefault();
        closeMenu();
        trigger.current.focus();
      }
      return;
    }
    if (!searchable || !list.current) return;
    const atSearch = event.target === search.current;
    if (atSearch && event.key === 'Enter' && query.trim()) {
      event.preventDefault();
      list.current.querySelector('a')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const links = Array.from(list.current.querySelectorAll('a'));
    const index = links.findIndex(link => link === event.target);
    if (!atSearch && index === -1) return;
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? index + 1 : atSearch ? links.length - 1 : index - 1;
    (links[next] ?? search.current)?.focus();
  }

  return <nav className={styles.nav} aria-label={t(workspace)} onKeyDown={handleKey}>
    <button type="button" className={styles.toggle} ref={trigger} aria-expanded={open} aria-controls={id}
      onClick={() => open ? closeMenu() : setOpen(true)}>
      <span className={styles.menuLabel}>{t(authCopy.navigation.menu)}</span>
      <span className={styles.location}>{t(active?.label || workspace)}</span>
      <span className={styles.chevron} aria-hidden="true" />
    </button>
    <div id={id} className={styles.panel} data-open={open}>
      {searchable && <div className={styles.filter}>
        <div className={styles.search}>
          <input type="search" ref={search} value={query} dir="auto" aria-label={copy.label} placeholder={copy.label}
            aria-controls={`${id}-links`} autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)} />
          {query && <button type="button" aria-label={copy.clear} title={copy.clear} onClick={clearSearch}>×</button>}
        </div>
        <p role="status" className={styles.results}>{query.trim() && (count
          ? `${copy.matches}: ${count.toLocaleString(language === 'ar' ? 'ar-EG' : 'en')}` : copy.empty)}</p>
      </div>}
      <div id={`${id}-links`} ref={list} className={styles.groups}>
        {visible.map(group => <div key={group.label} className={styles.group}>
          <p className={styles.groupTitle}>{t(group.label)}</p>
          <ul aria-label={t(group.label)}>{group.links.map(link =>
            <li key={link.href}><Link href={link.href} aria-current={link.href === activePath ? 'page' : undefined}
              onClick={closeMenu}>{t(link.label)}</Link></li>)}</ul>
        </div>)}
      </div>
    </div>
  </nav>;
}
