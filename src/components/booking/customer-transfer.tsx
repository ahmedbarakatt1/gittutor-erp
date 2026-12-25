'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import type { CustomerEnrollmentTransfer, TransferCustomerData } from '@/modules/booking/enrollment-transfers';
import { transferCopy as copy } from '@/locales/enrollment-transfers';
import { IdentityForm, TextField } from '../identity-form';
import { OfferTerms } from '../catalog/offer-terms';
import { credits } from '../packages/shared';
import { usePaymentClock } from '../payments/shared';
import { CairoTimestamp, Check, ReadState, SessionTime, money, useBookingRecord } from './shared';
import styles from './booking.module.css';
import formStyles from '../auth.module.css';
import { transferCopy as arabicTransferCopy } from '@/locales/ar-transaction/enrollment-transfers';
import { useSiteLanguage } from '@/components/site-language';

const textByLanguage = {
  en: { copy },
  ar: { copy: arabicTransferCopy },
};


export function TransferCustomerDetails({ data, state = 'proposed', showPaymentLink = true }: { data: TransferCustomerData; state?: string; showPaymentLink?: boolean }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const termsId = useId();
  const destination = data.destination || data.requested_destination, terms = data.terms, funding = data.funding;
  return <><div className={styles.columns}><section><h3>{copy.original}</h3><p>{data.source.title} · {data.source.tutor.display_name}</p><SessionTime start={data.source.start_at} end={data.source.end_at} /></section><section><h3>{copy.destination}</h3><p>{destination.title} · {destination.tutor.display_name}</p><SessionTime start={destination.start_at} end={destination.end_at} /></section></div><p className={styles.notice}>{state === 'committed' ? copy.applied : ['declined', 'expired'].includes(state) ? copy.actions.closed : data.destination ? copy.held : copy.noSeat}</p>{!['committed', 'declined', 'expired'].includes(state) && <p>{copy.cashOnly}</p>}{terms && <><dl className={styles.facts}>{[[copy.sourceTuition, terms.source_customer_price_minor], [copy.retained, terms.source_retained_charge_minor], [copy.releasedCash, terms.source_cash_release_minor], [copy.destinationTuition, terms.destination_quote.customer_price_minor], [copy.plannedCarry, terms.planned_carryover_minor]].map(([label, amount]) => <div key={String(label)}><dt>{label}</dt><dd><bdi>{money(amount as number, 'EGP', uiLanguage)}</bdi></dd></div>)}</dl>{terms.source_package_disposition && <dl className={styles.facts}><div><dt>{copy.returningCredits}</dt><dd>{credits(terms.source_package_disposition.released_credit_quanta, uiLanguage)}</dd></div><div><dt>{copy.extinguishingCredits}</dt><dd>{credits(terms.source_package_disposition.extinguished_credit_quanta, uiLanguage)}</dd></div><div><dt>{copy.returningValue}</dt><dd>{money(terms.source_package_disposition.released_value_minor, 'EGP', uiLanguage)}</dd></div><div><dt>{copy.extinguishingValue}</dt><dd>{money(terms.source_package_disposition.extinguished_value_minor, 'EGP', uiLanguage)}</dd></div></dl>}<details><summary>{copy.sourcePolicy}</summary><OfferTerms terms={terms.source_customer_policy} policyId={terms.source_policy_version_id} headingId={`${termsId}-source`} language={uiLanguage} /></details><OfferTerms terms={terms.destination_quote.customer_policy} policyId={terms.destination_quote.policy_version_id} headingId={`${termsId}-destination`} language={uiLanguage} /></>}{funding && <section><dl className={styles.facts}><div><dt>{copy.acceptedCarry}</dt><dd>{money(funding.accepted_carryover_minor, 'EGP', uiLanguage)}</dd></div><div><dt>{copy.additionalPosted}</dt><dd>{money(funding.posted_additional_minor, 'EGP', uiLanguage)}</dd></div><div><dt>{copy.additionalNeeded}</dt><dd>{money(funding.additional_required_minor, 'EGP', uiLanguage)}</dd></div><div><dt>{copy.payerCount}</dt><dd>{funding.carryover_accepted_count} / {funding.carryover_required_count}</dd></div></dl><p>{copy.additionalExplanation}</p>{showPaymentLink && funding.can_receive_additional_payment && funding.destination_charge_id && <Link className={styles.link} href={`/learn/payments/charges/${funding.destination_charge_id}`}>{copy.payment}</Link>}</section>}</>;
}

export function CustomerTransferReview({ id: initialId, learnerId }: { id: string; learnerId: string }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const [id, setId] = useState(initialId), now = usePaymentClock();
  const record = useBookingRecord<CustomerEnrollmentTransfer>(`enrollment-transfer-proposals/${id}?view=customer&learner_id=${learnerId}`), proposal = record.data;
  const current = proposal && now > 0 && now < Date.parse(proposal.expires_at);
  return <details className={styles.detail} data-proposal-id={id}><summary>{copy.review}{proposal && ` · ${copy.states[proposal.state]}`}</summary><ReadState pending={!proposal} {...record} />{proposal && <><p>{copy.description}</p>{proposal.superseded_by_proposal_id && <button type="button" className={formStyles.signout} onClick={() => setId(proposal.superseded_by_proposal_id!)}>{copy.replacement}</button>}{proposal.replaces_proposal_id && <p>{copy.replacementNotice}</p>}<p>{copy.expires}: <CairoTimestamp value={proposal.expires_at} /></p><TransferCustomerDetails data={proposal} state={proposal.state} /><ul>{proposal.required_actions.map(action => <li key={action}>{copy.actions[action]}</li>)}</ul>{proposal.accepted_at ? <p className={formStyles.saved}>{copy.accepted}</p> : ['proposed', 'accepted'].includes(proposal.state) && <IdentityForm action={`operation-proposals/${id}/accept`} submitLabel={copy.accept} successMessage={copy.accepted} disabled={!proposal.can_accept || !current} resettable={false} onSaved={record.reload} payload={() => ({ terms_hash: proposal.terms_hash, expected_version: proposal.version })}><Check name="transfer_consent" label={copy.consent} /></IdentityForm>}{!current && ['proposed', 'accepted'].includes(proposal.state) && <p>{copy.expired}</p>}{['proposed', 'accepted'].includes(proposal.state) && <IdentityForm action={`operation-proposals/${id}/decline`} submitLabel={copy.decline} successMessage={copy.declined} resettable={false} onSaved={record.reload} payload={form => ({ reason: String(form.get('reason')).trim(), expected_version: proposal.version })}><TextField name="reason" label={copy.reason} maxLength={2000} /></IdentityForm>}{proposal.state === 'committed' && proposal.destination && <p><Link className={styles.link} href={`/learn/bookings/${proposal.destination.enrollment_id}`}>{copy.openBooking}</Link></p>}</>}</details>;
}
