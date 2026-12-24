'use client';

import Link from 'next/link';
import { useStaffText } from '@/components/ar-staff-label';
import { useSiteLanguage } from '@/components/site-language';
import type { PrivateGroup } from '@/modules/private-groups/queries';
import { allPlacesLapsed } from '@/modules/private-groups/seats';
import { CairoInput, CairoTimestamp, SessionTime, instantField, money } from '../booking/shared';
import { IdentityForm, TextField } from '../identity-form';
import { PaymentReadState, usePaymentList } from '../payments/shared';
import styles from './private-groups.module.css';

type View = 'admin' | 'service';
type Seat = PrivateGroup['seats'][number];

/** Who has accepted and paid in each private group. Nothing here happens on its own. */
export function PrivateGroupFollowUp({ view }: { view: View }) {
  const t = useStaffText();
  const groups = usePaymentList<PrivateGroup>('private-groups');
  return <section aria-label={t('Private groups')}>
    <PaymentReadState pending={!groups.items} {...groups} />
    {groups.items?.length === 0 && <p className={styles.hint}>{t('No private group is waiting for deposits.')}</p>}
    <div className={styles.list}>{groups.items?.map(group => <GroupCard key={group.occurrence_id} group={group} view={view} onChange={groups.reload} />)}</div>
  </section>;
}

function GroupCard({ group, view, onChange }: { group: PrivateGroup; view: View; onChange: () => void }) {
  const t = useStaffText(), language = useSiteLanguage();
  const active = group.seats.filter(seat => seat.state === 'held' || seat.state === 'confirmed');
  const lapsed = allPlacesLapsed(group.seats);
  const holdsMoney = group.seats.some(seat => seat.deposit_paid || seat.receipt_pending);
  return <article className={styles.card}>
    <header>
      <h2>{group.subject} · {t('Group size')}: {group.group_size}</h2>
      <p>{group.tutor_name} · <SessionTime start={group.start_at} end={group.end_at} /></p>
      <p className={group.overdue ? styles.late : undefined}>{t('Pay the deposit by')}: <CairoTimestamp value={group.payment_due_at} />{group.overdue && <> · {t('Date passed')}</>}</p>
      {!group.fee_approved && <p className={styles.hint}>{t('The tutor fee is not set yet. The group is confirmed only after an administrator sets it.')}</p>}
      {group.change_pending && <p role="status">{t('A change to this group is waiting for answers.')}</p>}
    </header>
    <ul className={styles.seats}>{group.seats.map(seat => <li key={seat.enrollment_id}>
      <strong>{seat.display_name}</strong>
      <dl>
        <div><dt>{t('Session price')}</dt><dd>{money(seat.price_minor, 'EGP', language)} · {seat.accepted ? t('Price accepted') : t('Price not accepted yet')}</dd></div>
        <div><dt>{t('Deposit')}</dt><dd>{seat.state === 'expired' ? t('Place expired') : seat.deposit_paid ? t('Deposit paid') : seat.receipt_pending ? t('Receipt waiting for review') : t('Deposit not paid')}{seat.required_minor !== null && <> · {money(seat.required_minor, 'EGP', language)}</>}</dd></div>
      </dl>
      {view === 'admin' && seat.state === 'held' && !seat.deposit_paid && !seat.receipt_pending && !group.change_pending && <ReleaseSeat seat={seat} onChange={onChange} />}
    </li>)}</ul>
    {lapsed && <p className={styles.notice}>{t('The places expired when the session started.')}</p>}
    {!lapsed && active.length < group.group_size && <p className={styles.notice}>{view === 'admin'
      ? t('A place is free. Open the session and propose a smaller group; the friends accept the new price before it is confirmed.')
      : t('A place is free. An administrator changes the group size.')}</p>}
    <details>
      <summary>{t('Move the deposit date')}</summary>
      <IdentityForm action={`private-groups/${group.occurrence_id}/payment-due`} submitLabel={t('Save the new date')} successMessage={t('Deposit date moved.')}
        resettable={false} releaseKeyOnSuccess onSaved={onChange}
        payload={form => ({ payment_due_at: instantField(form, 'payment_due_at'), expected_version: group.version })}>
        <CairoInput key={group.version} name="payment_due_at" label={t('New deposit date')} />
      </IdentityForm>
    </details>
    {view === 'admin' && <details>
      <summary>{t('Cancel this group')}</summary>
      {holdsMoney || group.change_pending
        ? <p className={styles.hint}>{t('A friend has paid or sent a receipt, or a change is waiting. Resolve that first.')}</p>
        : <IdentityForm action={`private-groups/${group.occurrence_id}/cancel`} submitLabel={t('Cancel the group')} successMessage={t('Group cancelled. The request is back under review.')}
            resettable={false} releaseKeyOnSuccess onSaved={onChange}
            payload={form => ({ reason: String(form.get('reason') || '').trim(), expected_version: group.version })}>
            <TextField name="reason" label={t('Reason')} maxLength={2000} hint={t('A group holding money is cancelled through the reviewed cancellation on the session screen.')} />
          </IdentityForm>}
    </details>}
    <p className={styles.links}>
      <Link href={`/${view}/requests?request=${group.request_id}`}>{t('Open the request')}</Link>
      {view === 'admin' && <Link href={`/admin/schedule?occurrence=${group.occurrence_id}`}>{t('Open the session')}</Link>}
    </p>
  </article>;
}

function ReleaseSeat({ seat, onChange }: { seat: Seat; onChange: () => void }) {
  const t = useStaffText();
  return <details>
    <summary>{t('Release this place')}</summary>
    <IdentityForm action={`enrollments/${seat.enrollment_id}/cancel`} submitLabel={t('Release the place')} successMessage={t('Place released.')}
      resettable={false} releaseKeyOnSuccess onSaved={onChange}
      payload={form => ({ reason: String(form.get('reason') || '').trim(), remedy_proposal_id: null, expected_version: seat.version })}>
      <TextField name="reason" label={t('Reason')} maxLength={2000} />
    </IdentityForm>
  </details>;
}
