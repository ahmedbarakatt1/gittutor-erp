import Link from 'next/link';
import { LanguageSwitch } from '@/components/site-language';
import { TutorActivationForm } from '@/components/tutor-username';
import { getSiteLanguage } from '@/server/site-language';
import { pageMetadata } from '@/server/page-metadata';
import styles from '@/components/auth.module.css';

export const generateMetadata = pageMetadata({ title: 'Activate tutor account | Git Tutor', robots: { index: false, follow: false } });

export default async function ActivateTutorPage() {
  const ar = await getSiteLanguage() === 'ar';
  return <><LanguageSwitch /><div className={styles.authPage}>
    <Link className={styles.brand} href="/login">{ar ? 'رجوع لتسجيل الدخول' : 'Back to sign in'}</Link>
    <main className={styles.verification}>
      <h1>{ar ? 'تفعيل حساب مدرس' : 'Activate tutor account'}</h1>
      <p>{ar ? 'استخدم الكود اللي استلمته من الإدارة وإيميل خاص بيك مش مسجّل قبل كده. هتحتاج الإيميل لتأكيد الحساب واسترجاعه.'
        : 'Enter the code from your admin and a private email not already registered. You need it for verification and account recovery.'}</p>
      <TutorActivationForm />
    </main>
  </div></>;
}
