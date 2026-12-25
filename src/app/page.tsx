import { LanguageSwitch } from '@/components/site-language';
import { groupTuition, individualTuition } from '@/modules/catalog/public-tuition';
import { formatMinorUnits } from '@/modules/shared/format';
import { StudyExample } from '@/components/study-example';
import { HomeNavigation } from '@/components/home-navigation';
import { GizaAccent } from '@/components/giza-accent';
import { getSiteLanguage } from '@/server/site-language';
import { dashboardLabel, homeMessages } from '@/locales/ar-public';
import { catalogCopy } from '@/locales/catalog';
import Link from 'next/link';
import { PublicContactLinks } from '@/components/public-contact';
import { BrandLogo } from '@/components/brand-logo';
import { publicWorkspaceHome } from '@/server/auth';

export default async function HomePage() {
  const language = await getSiteLanguage();
  const copy = homeMessages(language);
  const workspace = await publicWorkspaceHome();
  const dashboard = dashboardLabel(language);
  const money = (minor: number) => formatMinorUnits(minor, 'EGP', copy.locale, true);
  return (
    <>
      <a className="skip-link" href="#main">{copy.navigation.skip}</a>
      <LanguageSwitch workspaceHome={workspace} />
      <header className="site-header container" id="top">
        <Link className="brand-link" href={workspace || '#top'} aria-label={workspace ? dashboard : copy.brand}><BrandLogo compact /></Link>
        <HomeNavigation label={copy.navigation.label} menu={language === 'ar' ? 'القائمة' : 'Menu'}
          account={<Link className="account-link" href={workspace || '/login'}>{workspace ? dashboard : copy.navigation.account}</Link>}>
          <Link href="/subjects">{copy.navigation.subjects}</Link>
          <a href="#formats">{copy.navigation.formats}</a>
          <a href="#how-it-works">{copy.navigation.how}</a>
          <a href="#questions">{copy.navigation.faq}</a>
          <Link href="/support">{language === 'ar' ? 'الدعم' : 'Support'}</Link>
        </HomeNavigation>
      </header>

      <main id="main">
        <section className="hero container" aria-labelledby="hero-title">
          <div className="hero-copy">
            <h1 id="hero-title">{copy.hero.title.replace(copy.hero.emphasis, '')}<span>{copy.hero.emphasis}
              <svg viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true">
                <path d="M3 16Q103 -2 297 10Q110 8 21 22" fill="none" stroke="currentColor" strokeWidth="6" />
              </svg>
            </span></h1>
            <p className="hero-lead">{copy.hero.lead}</p>
            <p className="hero-body">{copy.hero.body}</p>
            <div className="hero-actions">
              <Link className="button button-primary" href="/learn/requests">{copy.hero.primary}</Link>
              <a className="text-link" href="#how-it-works">{copy.hero.secondary}</a>
            </div>
            <p className="hero-note">{copy.hero.note}</p>
          </div>
          <div className="hero-example">
            <StudyExample language={language} copy={copy.example} />
          </div>
        </section>

        <section className="subjects-section container section-spacing" id="subjects" aria-labelledby="subjects-title">
          <div className="section-intro">
            <h2 id="subjects-title">{copy.subjects.title}</h2>
            <p>{copy.subjects.lead}</p>
          </div>
          <div className="subject-grid">
            {copy.subjects.items.map((subject, index) => (
              <article className="subject-item" key={subject.slug}>
                <span className="subject-symbol" aria-hidden="true">{subject.symbol}</span>
                <div>
                  <h3><Link href={`/learn/requests?topic=${encodeURIComponent(catalogCopy.subjectDetails[subject.slug].title)}`}
                    aria-describedby={`subject-${index}`}>{subject.name}</Link></h3>
                  <p id={`subject-${index}`}>{subject.description}</p>
                </div>
                <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 12h17m-7-7 7 7-7 7" /></svg>
              </article>
            ))}
          </div>
          <p><Link className="text-link" href="/offers">{copy.navigation.offers}</Link></p>
        </section>

        <section className="formats-section section-spacing" id="formats" aria-labelledby="formats-title">
          <div className="container formats-layout">
            <div className="formats-intro">
              <h2 id="formats-title">{copy.formats.title}</h2>
              <p>{copy.formats.lead}</p>
              <div className="private-format">
                <h3>{copy.formats.privateTitle}</h3>
                <p className="private-tuition"><strong>{money(individualTuition.price_minor)}</strong> {language === 'ar' ? 'للحصة' : 'per session'}</p>
                <p>{copy.formats.privateBody}</p>
              </div>
            </div>
            <div className="group-format">
              <h3>{copy.formats.groupTitle}</h3>
              <p>{copy.formats.groupBody}</p>
              <ul className="tuition-list">
                {groupTuition.map((tier) => (
                  <li key={tier.students}>
                    <div className="group-size"><strong>{tier.students.toLocaleString(copy.locale)}</strong><span>{copy.formats.students}</span></div>
                    <div className="group-price"><strong data-testid={`tuition-${tier.price_minor / 100}`}>{money(tier.price_minor)}</strong><span>{copy.formats.perStudent}</span></div>
                  </li>
                ))}
              </ul>
              <p className="pricing-terms">{copy.formats.terms}</p>
            </div>
          </div>
        </section>

        <section className="how-section container section-spacing" id="how-it-works" aria-labelledby="how-title">
          <h2 id="how-title">{copy.how.title}</h2>
          <ol className="journey-list">
            {copy.how.steps.map((step) => (
              <li key={step.title}><h3>{step.title}</h3><p>{step.body}</p></li>
            ))}
          </ol>
        </section>

        <section className="faq-section container section-spacing" id="questions" aria-labelledby="faq-title">
          <div className="section-intro"><h2 id="faq-title">{copy.faq.title}</h2><p>{copy.faq.lead}</p></div>
          <div className="faq-list">
            {copy.faq.items.map((item) => (
              <details key={item.question}>
                <summary>{item.question}<span className="disclosure-mark" aria-hidden="true" /></summary>
                <p>{item.answer}</p>
              </details>
            ))}
          </div>
        </section>
      </main>

      <footer className="site-footer container">
        <div className="footer-invitation"><div><h2>{copy.footer.title}</h2><p>{copy.footer.body}</p><Link className="button button-primary" href="/subjects">{copy.navigation.explore}</Link></div><GizaAccent /></div>
        <div className="footer-bottom"><BrandLogo /><PublicContactLinks /><Link href="/apply-to-teach">{copy.navigation.teach}</Link><a href="#top">{copy.footer.back}</a></div>
      </footer>
    </>
  );
}
