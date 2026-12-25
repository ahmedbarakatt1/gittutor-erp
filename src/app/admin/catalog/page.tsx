import { pageMetadata } from '@/server/page-metadata';
import { requireAccount } from '@/server/auth';
import { PortalShell } from '@/components/portal-shell';
import { AdminCatalog } from '@/components/catalog/admin-catalog';
import { catalogCopy } from '@/locales/catalog';
import { authConfiguration, serverSupabase } from '@/server/supabase';
import { getWorkflowImport } from '@/modules/workflow-import/queries';
import { catalogCopy as arabicCatalogCopy } from '@/locales/ar-transaction/catalog';
import { getSiteLanguage } from '@/server/site-language';


const textByLanguage = {
  en: { catalogCopy },
  ar: { catalogCopy: arabicCatalogCopy },
};

export const generateMetadata = pageMetadata({ title: 'Catalog and policies | Git Tutor', robots: { index: false, follow: false } });
export default async function CatalogAdminPage() {
  const uiLanguage = await getSiteLanguage();
  const { catalogCopy } = textByLanguage[uiLanguage];

  const account = await requireAccount('admin');
  const client = await serverSupabase();
  const courses = await getWorkflowImport(client).then(data => data?.snapshot.courses ?? []).catch(() => null);
  const ar = uiLanguage === 'ar';
  return <PortalShell kind="admin" account={account} title={catalogCopy.admin.title} description={catalogCopy.admin.description} activePath="/admin/catalog" showAccount={false}>
    {courses === null ? <p role="status">{ar ? 'تعذر تحميل أسماء المقررات من الملف.' : 'Workbook course names could not be loaded.'}</p> : courses.length > 0 && <details id="workbook-courses"><summary>{ar ? 'أسماء المقررات من ملف التشغيل' : 'Course names from the workbook'}</summary>
      <p>{ar ? 'هذه أسماء وردت في الجلسات، وليست عروضًا منشورة أو أسعارًا معتمدة.' : 'These names appeared in session history. They are not published offers or approved prices.'}</p>
      <ul>{courses.map(course => <li key={course}>{course}</li>)}</ul>
    </details>}
    <AdminCatalog isolated={authConfiguration().isolated} />
  </PortalShell>;
}
