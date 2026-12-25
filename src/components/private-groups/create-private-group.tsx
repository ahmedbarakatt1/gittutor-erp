'use client';

import Link from 'next/link';
import { useId, useState, type FormEvent } from 'react';
import { useStaffText } from '@/components/ar-staff-label';
import { sessionFetch } from '@/components/session-fetch';
import { useSiteLanguage } from '@/components/site-language';
import { offerChoices } from '@/modules/private-groups/offers';
import type { PrivateGroupLearner, PrivateGroupOptions } from '@/modules/private-groups/queries';
import type { TutoringRequestView } from '@/modules/requests/queries';
import { CairoInput, Select, instantField, money } from '../booking/shared';
import { IdentityForm } from '../identity-form';
import { PaymentReadState, usePaymentRecord } from '../payments/shared';
import formStyles from '../auth.module.css';
import styles from './private-groups.module.css';

export function PrivateGroupCreated({ view }: { view: 'admin' | 'service' }) {
  const t = useStaffText();
  return <p className={styles.notice} role="status">{t('Private group created. Each friend can now accept the price and pay the deposit.')} <Link href={`/${view}/private-groups`}>{t('Follow up private groups')}</Link></p>;
}

/** Staff turn a request into a session that only the friends who asked for it can see. */
export function CreatePrivateGroup({ request, view, onCreated }: { request: TutoringRequestView; view: 'admin' | 'service'; onCreated: () => void }) {
  const t = useStaffText();
  const [open, setOpen] = useState(false);
  if (request.state === 'matched') return <div className={styles.create}><p className={styles.hint}>{t('This request already has a proposed session. If its private group was created, follow it up on the private groups page. To create a group instead of an ordinary proposed session, set the next step back to reviewing first.')} <Link href={`/${view}/private-groups`}>{t('Follow up private groups')}</Link></p></div>;
  return <details className={styles.create} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('Create a private group for friends')}</summary>
    {open && <GroupForm request={request} onCreated={onCreated} />}
  </details>;
}

function GroupForm({ request, onCreated }: { request: TutoringRequestView; onCreated: () => void }) {
  const t = useStaffText(), language = useSiteLanguage();
  const options = usePaymentRecord<PrivateGroupOptions>('private-groups/options');
  const asked = Number(request.format.replace('group', '')) || 0;
  const [offerId, setOfferId] = useState(''), [tutorId, setTutorId] = useState('');
  const [friends, setFriends] = useState<PrivateGroupLearner[]>([]);
  const offer = options.data?.offers.find(item => item.offer_id === offerId);
  const tutors = options.data?.tutors.filter(tutor => offer && tutor.subject_ids.includes(offer.subject_id)) ?? [];
  const members: PrivateGroupLearner[] = [request.learner, ...friends];
  const offers = offerChoices(options.data?.offers ?? [], asked);

  return <>
    <p className={styles.hint}>{t('Use this when friends already want to study together. Only they can see the session.')}</p>
    <PaymentReadState pending={!options.data} error={options.error} reload={options.reload} />
    <Select name="group_offer" label={t('Subject and group size')} value={offerId} onChange={value => { setOfferId(value); setTutorId(''); }}>
      <option value="">{t('Choose the subject and size')}</option>
      {offers.map(item => <option key={item.offer_id} value={item.offer_id}>{item.subject} · {t('Group size')}: {item.group_size} · {item.duration_minutes} {t('minutes')} · {money(item.price_minor, 'EGP', language)} {t('per student')}{item.reference && ` · ${item.reference}`}</option>)}
    </Select>
    <FriendPicker members={members} size={offer?.group_size ?? (asked || 4)}
      onAdd={friend => setFriends(current => [...current, friend])}
      onRemove={id => setFriends(current => current.filter(friend => friend.learner_id !== id))} />
    <IdentityForm action="private-groups" submitLabel={t('Create the private group')} successMessage={t('Private group created. Each friend can now accept the price and pay the deposit.')}
      resettable={false} disabled={!offer || !tutorId || members.length !== offer.group_size} onSaved={onCreated}
      payload={form => {
        if (!offer || !tutorId) throw new Error('CHOOSE_GROUP');
        const start_at = instantField(form, 'start_at');
        return { request_id: request.request_id, offer_id: offer.offer_id, tutor_id: tutorId, start_at,
          end_at: new Date(Date.parse(start_at) + offer.duration_minutes * 60_000).toISOString(),
          learner_ids: members.map(member => member.learner_id), payment_due_at: instantField(form, 'payment_due_at') };
      }}>
      <Select name="tutor_id" label={t('Tutor')} value={tutorId} onChange={setTutorId}>
        <option value="">{offer ? t('Choose the tutor') : t('Choose the subject first')}</option>
        {tutors.map(tutor => <option key={tutor.tutor_id} value={tutor.tutor_id}>{tutor.display_name}</option>)}
      </Select>
      <CairoInput name="start_at" label={t('Session start')} />
      <CairoInput name="payment_due_at" label={t('Pay the deposit by')} />
      <p className={styles.hint}>{t('Nothing is cancelled automatically after the deposit date. Unpaid friends appear on the follow-up list.')}</p>
    </IdentityForm>
  </>;
}

function FriendPicker({ members, size, onAdd, onRemove }: { members: PrivateGroupLearner[]; size: number; onAdd: (friend: PrivateGroupLearner) => void; onRemove: (id: string) => void }) {
  const t = useStaffText(), inputId = useId();
  const [email, setEmail] = useState(''), [found, setFound] = useState<PrivateGroupLearner[] | null>(null);
  const [error, setError] = useState(''), [pending, setPending] = useState(false);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true); setError(''); setFound(null);
    try {
      const response = await sessionFetch('/api/v1/private-groups/find-learners', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
      });
      const body = await response.json() as { data?: { items: PrivateGroupLearner[] }; message?: string };
      if (!response.ok || !body.data) setError(t(body.message || 'The search did not finish. Try again.'));
      else setFound(body.data.items);
    } catch { setError(t('The search did not finish. Try again.')); }
    finally { setPending(false); }
  }

  return <section aria-label={t('Friends in this group')}>
    <h3>{t('Friends in this group')} ({members.length}/{size})</h3>
    <ul className={styles.members}>{members.map((member, index) => <li key={member.learner_id}>
      <span>{member.display_name}{index === 0 && <> · {t('Asked for the group')}</>}</span>
      {index > 0 && <button type="button" className={formStyles.signout} onClick={() => onRemove(member.learner_id)}>{t('Remove from group')}</button>}
    </li>)}</ul>
    {members.length < size && <form className={styles.find} onSubmit={search}>
      <div className={formStyles.field}>
        <label htmlFor={inputId}>{t('Email of a friend or their guardian')}</label>
        <input id={inputId} type="email" required value={email} onChange={event => setEmail(event.target.value)} />
      </div>
      <button type="submit" className={formStyles.signout} disabled={pending}>{t('Find account')}</button>
    </form>}
    {error && <p className={formStyles.error} role="alert">{error}</p>}
    {found?.length === 0 && <p role="status">{t('No verified account uses this email. Ask the friend or their guardian to sign up first.')}</p>}
    {found && found.length > 0 && <ul className={styles.members}>{found.map(learner => <li key={learner.learner_id}>
      <span>{learner.display_name}</span>
      <button type="button" className={formStyles.signout} disabled={members.length >= size || members.some(member => member.learner_id === learner.learner_id)}
        onClick={() => { onAdd(learner); setFound(null); setEmail(''); }}>{t('Add to group')}</button>
    </li>)}</ul>}
  </section>;
}
