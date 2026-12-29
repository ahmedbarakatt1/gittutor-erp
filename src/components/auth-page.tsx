import Link from 'next/link';
import { BrandLogo } from '@/components/brand-logo';
import { LanguageSwitch } from '@/components/site-language';
import { dashboardLabel, publicAuth } from '@/locales/ar-public';
import { publicWorkspaceHome } from '@/server/auth';
import { getSiteLanguage } from '@/server/site-language';
import { AuthForm } from './auth-form';
import styles from './auth-entry.module.css';

function StudySketch() {
  return (
    <svg className={styles.sketch} viewBox="0 0 320 156" aria-hidden="true" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <g transform="rotate(-7 154 88)" stroke="var(--ink)" strokeWidth="3">
        {/* The two leaves of an exercise book meet at the crease. */}
        <path fill="var(--brand)" d="M18 29Q87 15 146 39Q204 15 273 29V138Q210 124 146 146Q80 124 18 138Z" />
        <path fill="var(--canvas)" d="M23 19Q94 9 146 33Q198 9 269 19V128Q206 115 146 139Q86 115 23 128ZM146 33V139" />
        <path strokeWidth="2" d="M44 40Q84 35 121 49M44 58Q76 55 100 62M44 88Q72 84 119 96M44 106Q70 102 89 106M169 102H243M182 113V46" />
        <path stroke="var(--brand)" strokeWidth="4" d="M167 58Q202 141 238 42" />
        <circle cx="203" cy="95" r="5" fill="var(--accent)" />
      </g>
      <g transform="rotate(36 251 79)" stroke="var(--ink)" strokeWidth="3">
        <path fill="var(--accent)" d="M239 22H263V130L251 154L239 130Z" />
        <path fill="var(--surface)" d="M239 22H263V38H239ZM239 130H263L251 154Z" />
        <path fill="var(--brand)" d="M239 22V13Q239 6 246 6H256Q263 6 263 13V22Z" />
        <path d="M251 39V129M248 147H254" />
      </g>
    </svg>
  );
}

export async function AuthPage({ mode, unavailable, forbidden, returnTo }: { mode: 'login' | 'signup' | 'recover'; unavailable?: boolean; forbidden?: boolean; returnTo?: string }) {
  const language = await getSiteLanguage();
  const copy = publicAuth(language);
  const text = copy[mode];
  const workspace = await publicWorkspaceHome();
  const home = workspace ? dashboardLabel(language) : copy.home;
  return (
    <div className={styles.page}>
      <LanguageSwitch workspaceHome={workspace} />
      <main className={styles.layout}>
        <div className={styles.spread}>
          <header className={styles.cover}>
            <Link className={styles.home} href={workspace || '/'} aria-label={home}>
              <BrandLogo compact />
              {home}
            </Link>
            <h1 id="auth-heading">{text.title}</h1>
            <p id="auth-description">{text.description}</p>
            <StudySketch />
          </header>
          <div className={styles.sheet}>
            <AuthForm mode={mode} unavailable={unavailable} forbidden={forbidden} returnTo={returnTo} />
            <p className={styles.links}>{text.alternative} <Link href={mode === 'login' ? '/signup' : '/login'}>{text.link}</Link></p>
          </div>
        </div>
      </main>
    </div>
  );
}
