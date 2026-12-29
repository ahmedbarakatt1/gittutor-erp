import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { PortalShell } from '../../src/components/portal-shell';
import { filterNavigation } from '../../src/components/portal-navigation';
import { SiteLanguageProvider } from '../../src/components/site-language';
import type { SiteLanguage } from '../../src/locales/language';
import type { PortalKind } from '../../src/locales/auth';

vi.mock('server-only', () => ({}));

const roles = { learn: 'guardian', tutor: 'tutor', service: 'customer_service', admin: 'admin' } as const;

test('the filter searches authorized labels in both scripts and keeps group and route order', () => {
  const requests = { href: '/admin/requests', label: 'Session requests' };
  const customers = { href: '/admin/customers', label: 'Customers' };
  const history = { href: '/admin/sessions', label: 'Session history' };
  const groups = [
    { label: 'Workspace', links: [requests, customers] },
    { label: 'Lessons', links: [history] },
  ];
  expect(filterNavigation(groups, '  SeSSion  ').flatMap(group => group.links)).toEqual([requests, history]);
  expect(filterNavigation(groups, 'طَلَبـات الحصص')).toEqual([{ label: 'Workspace', links: [requests] }]);
  expect(filterNavigation(groups, 'العُملاء')).toEqual([{ label: 'Workspace', links: [customers] }]);
  expect(filterNavigation(groups, 'Workspace')).toEqual([groups[0]]);
  expect(filterNavigation(groups, 'Campaigns')).toEqual([]);
  expect(filterNavigation(groups, '   ').flatMap(group => group.links)).toEqual([requests, customers, history]);
});

function renderPortal(kind: PortalKind, activePath: string, language: SiteLanguage) {
  const children = createElement(PortalShell, { kind, activePath, account: {
    account_id: 'test-reference', verified: true, roles: [roles[kind]], locale: 'en', authorized_learner_ids: [],
  } });
  const props = { language, children };
  return renderToStaticMarkup(createElement(SiteLanguageProvider, props));
}

test.each([['en', 'Find a page'], ['ar', 'ابحث عن صفحة']] as const)(
  'admin navigation offers a localized filter while preserving the active destination (%s)', (language, label) => {
    const html = renderPortal('admin', '/admin/requests', language);
    expect(html.includes(`aria-label="${label}"`)).toBe(true);
    expect(html).toContain('type="search"');
    expect(html).toMatch(/<a(?=[^>]*aria-current="page")(?=[^>]*href="\/admin\/requests")/);
    expect(html).not.toContain('href="/admin/campaigns"');
    expect(html).not.toContain('href="/learn"');
  },
);

test.each([['learn', '/learn/bookings'], ['tutor', '/tutor/schedule'], ['service', '/service/support']] as const)(
  '%s keeps its short menu and current page without admin links', (kind, href) => {
    const html = renderPortal(kind, href, 'en');
    expect(html).not.toContain('type="search"');
    expect(html).not.toContain('href="/admin');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html.match(/<a[^>]+aria-current="page"[^>]*>/)?.[0]).toContain(`href="${href}"`);
    expect(html).toContain('data-testid="account-id" dir="ltr">test-reference');
  },
);
