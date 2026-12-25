'use client';

import Link from 'next/link';
import { packageWorkflowLabel } from '@/modules/packages/workflow-label';
import { useState, type ReactNode } from 'react';
import type { PackageSummary, PackageDetail, PackageLot, PackageMovement, PackageCoverage, PackageTransfer } from '@/modules/packages/queries';
import { packageCopy as copy } from '@/locales/packages';
import { usePagedRecords } from '../identity-workspaces';
import { CairoTimestamp, Check, money } from '../booking/shared';
import { IdentityForm } from '../identity-form';
import { PackageReadState, credits, usePackageRecord } from './shared';
import { PackageTerms } from './contract-terms';
import { PackageRenewal, PackageTransferForm } from './package-actions';
import { PackageProposalReview } from './package-proposals';
import styles from './packages.module.css';
import { CustomerCreditConversion } from '../payments/package-funding';
import { paymentCopy } from '@/locales/payments';
import { packageCopy as arabicPackageCopy } from '@/locales/ar-transaction/packages';
import { paymentCopy as arabicPaymentCopy } from '@/locales/ar-transaction/payments';
import { useSiteLanguage } from '@/components/site-language';

const textByLanguage = {
  en: { copy, paymentCopy },
  ar: { copy: arabicPackageCopy, paymentCopy: arabicPaymentCopy },
};


export function PackageBalances({ item }: { item: PackageSummary }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  return <><section className={styles.section} aria-label={copy.purchase}><h2>{item.title}</h2><p>{item.learner.display_name}</p><p>{copy.states[item.purchase_state]}</p>{item.purchase_state === 'pending_funding' && <div className={styles.notice}><h3>{copy.pendingTitle}</h3><p>{copy.pendingDescription}</p></div>}<div className={styles.split}><section><h3>{copy.purchase}</h3><dl className={styles.facts}><div><dt>{copy.purchasedCredits}</dt><dd><bdi dir="auto">{credits(item.purchased_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.activatedCredits}</dt><dd><bdi dir="auto">{credits(item.purchased_granted_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.created}</dt><dd><bdi dir="auto"><CairoTimestamp value={item.created_at} /></bdi></dd></div></dl></section><section><h3>{copy.charge}</h3><dl className={styles.facts}><div><dt>{copy.purchaseAmount}</dt><dd><bdi dir="auto">{money(item.charge.original_minor, item.currency, uiLanguage)}</bdi></dd></div><div><dt>{copy.netCharge}</dt><dd><bdi dir="auto">{money(item.charge.net_minor, item.currency, uiLanguage)}</bdi></dd></div><div><dt>{copy.paid}</dt><dd><bdi dir="auto">{item.charge.allocated_minor === null ? copy.unavailable : money(item.charge.allocated_minor, item.currency, uiLanguage)}</bdi></dd></div><div><dt>{copy.balance}</dt><dd><bdi dir="auto">{item.charge.balance_minor === null ? copy.unavailable : money(item.charge.balance_minor, item.currency, uiLanguage)}</bdi></dd></div></dl>{item.charge.funding_integration_state !== 'ready' && <p>{copy.fundingUnavailable}</p>}<p className={styles.reference}>{copy.chargeReference}: {item.charge.charge_id}</p></section></div></section>
    <section className={styles.section} aria-label={copy.usable}><h2>{copy.usable}</h2><p>{copy.creditValueNote}</p>{item.financing_state === 'held' && <div className={styles.notice}><h3>{copy.financingHold}</h3><p>{copy.financingHoldDescription}</p><p>{credits(item.held_credit_quanta, uiLanguage)} · {money(item.held_value_minor, 'EGP', uiLanguage)}</p></div>}<dl className={styles.facts}><div><dt>{copy.usableNow}</dt><dd><bdi dir="auto">{credits(item.usable_available_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.carryingValue}</dt><dd><bdi dir="auto">{money(item.usable_available_value_minor, item.currency, uiLanguage)}</bdi></dd></div></dl><h3>{copy.recordedBalances}</h3><div className={styles.tableWrap} role="region" aria-label={copy.usable} tabIndex={0}><table className={styles.table}><thead><tr><th scope="col">{copy.source}</th><th scope="col">{copy.quantity}</th><th scope="col">{copy.carryingValue}</th></tr></thead><tbody>{(['available', 'reserved', 'consumed', 'expired', 'transferred_out'] as const).map(bucket => <tr key={bucket}><th scope="row">{bucket === 'transferred_out' ? copy.transferred : bucket === 'available' ? copy.recordedAvailable : copy[bucket]}</th><td>{credits(item.balances[`${bucket}_credit_quanta`], uiLanguage)}</td><td>{money(item.balances[`${bucket}_value_minor`], item.currency, uiLanguage)}</td></tr>)}</tbody></table></div>{item.next_expiry_at && <p>{copy.nextExpiry}: <CairoTimestamp value={item.next_expiry_at} /></p>}<h3>{copy.origins}</h3><ul className={styles.list}>{item.origin_totals.map(origin => <li key={origin.origin_kind}>{copy.originLabels[origin.origin_kind]} · {credits(origin.granted_credit_quanta, uiLanguage)} · {money(origin.granted_value_minor, 'EGP', uiLanguage)}</li>)}</ul>{item.origin_totals.some(origin => origin.origin_kind === 'complimentary') && <p>{copy.bonusNotice}</p>}</section></>;
}

export function CustomerPackageDetail({ id }: { id: string }) {
  const uiLanguage = useSiteLanguage();
  const { copy, paymentCopy } = textByLanguage[uiLanguage];

  const record = usePackageRecord<PackageDetail>(`packages/${id}`); const item = record.data;
  return <><Link className={styles.link} href="/learn/packages">{copy.back}</Link><PackageReadState pending={!item} {...record} />{item && <div key={`${id}-${item.package.version}`}><PackageBalances item={item.package} />{packageWorkflowLabel(item) === 'renewed' && <p className={styles.notice}>{copy.renewedLabel}</p>}{item.package.charge.funding_integration_state === 'ready' && <p><Link className={styles.link} href={`/learn/payments/charges/${item.package.charge.charge_id}`}>{paymentCopy.openInstructions}</Link></p>}<PackageTerms contract={item.contract} offers={item.eligible_offers} /><PackageHistory packageId={id} /><section className={styles.section}><h2>{copy.proposals}</h2>{item.package.pending_proposals.length ? item.package.pending_proposals.map(ref => <PackageProposalReview key={ref.proposal_id} id={ref.proposal_id} learnerId={item.package.learner.learner_id} view="customer" />) : <p>{copy.noProposals}</p>}</section><CustomerCreditConversion item={item.package} /><PackageRenewal item={item.package} /><PackageTransferForm item={item.package} onSaved={record.reload} /></div>}</>;
}

function HistorySection({ title, description, children, initial = false }: { title: string; description?: string; children: ReactNode; initial?: boolean }) {
  const [open, setOpen] = useState(initial); return <details className={styles.section} open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>{title}</summary>{description && <p>{description}</p>}{open && children}</details>;
}
export function PackageHistory({ packageId, admin = false }: { packageId: string; admin?: boolean }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  return <><HistorySection title={copy.movements} description={copy.movementDescription} initial><MovementHistory packageId={packageId} admin={admin} /></HistorySection><HistorySection title={copy.lots} description={copy.lotDescription}><LotHistory packageId={packageId} /></HistorySection><HistorySection title={copy.reservations}><CoverageHistory packageId={packageId} admin={admin} /></HistorySection><HistorySection title={copy.lineage}><TransferHistory packageId={packageId} admin={admin} /></HistorySection></>;
}
function MovementHistory({ packageId, admin }: { packageId: string; admin: boolean }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const records = usePagedRecords<PackageMovement>(`packages/${packageId}/movements`);
  return <><PackageReadState pending={records.items === null} {...records} />{records.items?.length === 0 && <p>{copy.emptyHistory}</p>}<ol className={styles.list}>{records.items?.map(item => <li key={item.movement_id}><h3>{copy.movementLabels[item.kind]}</h3><p><bdi dir="ltr">{credits(item.credit_quanta, uiLanguage)} · {money(item.value_minor, item.currency, uiLanguage)}</bdi></p><p><CairoTimestamp value={item.effective_at} /></p>{item.enrollment_id && !admin && <p><Link className={styles.link} href={`/learn/bookings/${item.enrollment_id}`}>{copy.relatedBooking}</Link></p>}<p className={styles.reference}>{copy.reference}: {item.movement_id}</p></li>)}</ol></>;
}
function LotHistory({ packageId }: { packageId: string }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const records = usePagedRecords<PackageLot>(`packages/${packageId}/lots`);
  return <><PackageReadState pending={records.items === null} {...records} />{records.items?.length === 0 && <p>{copy.noLots}</p>}<ul className={styles.list}>{records.items?.map(item => <li key={item.lot_id}><h3>{copy.originLabels[item.origin_kind]}</h3>{item.financing_state === 'held' && <p className={styles.notice}>{copy.financingHold}</p>}<p>{copy.creditBasis(item.base_duration_minutes)}</p><p>{copy.coverageRules[item.coverage_rule]}</p><dl className={styles.facts}><div><dt>{copy.recordedAvailable}</dt><dd><bdi dir="auto">{credits(item.balances.available_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.carryingValue}</dt><dd><bdi dir="auto">{money(item.balances.available_value_minor, 'EGP', uiLanguage)}</bdi></dd></div><div><dt>{copy.expiry}</dt><dd><bdi dir="auto">{item.expires_at ? <CairoTimestamp value={item.expires_at} /> : copy.neverExpires}</bdi></dd></div></dl><p className={styles.reference}>{copy.reference}: {item.lot_id}</p></li>)}</ul></>;
}
export function CoverageRecord({ item, admin = false, onSaved }: { item: PackageCoverage; admin?: boolean; onSaved?: () => void }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  return <section className={styles.detail}><h3>{item.service_satisfied ? copy.covered : copy.reservations}</h3><p>{copy.states[item.state]}</p><dl className={styles.facts}><div><dt>{copy.reserved}</dt><dd><bdi dir="auto">{credits(item.reserved_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.appliedValue}</dt><dd><bdi dir="auto">{money(item.carrying_value_minor, 'EGP', uiLanguage)}</bdi></dd></div><div><dt>{copy.agreedTopUp}</dt><dd><bdi dir="auto">{item.agreed_top_up_minor === null ? copy.unknownPrice : money(item.agreed_top_up_minor, 'EGP', uiLanguage)}</bdi></dd></div></dl><p>{item.funding_integration_state === 'ready' ? copy.confirmationAvailable : copy.confirmationPending}</p>{!admin && <p><Link className={styles.link} href={`/learn/bookings/${item.enrollment_id}`}>{copy.relatedBooking}</Link></p>}{item.can_release && <details><summary>{copy.release}</summary><p>{copy.releaseDescription}</p><IdentityForm action={`package-reservations/${item.reservation_id}/release`} submitLabel={copy.release} successMessage={copy.released} resettable={false} onSaved={onSaved} payload={() => ({ reason: 'customer_requested_release', expected_version: item.version })}><Check name="release_consent" label={copy.consent} /></IdentityForm></details>}</section>;
}
function CoverageHistory({ packageId, admin }: { packageId: string; admin: boolean }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const records = usePagedRecords<PackageCoverage>(`packages/${packageId}/coverage`);
  return <><PackageReadState pending={records.items === null} {...records} />{records.items?.length === 0 && <p>{copy.noReservations}</p>}{records.items?.map(item => <CoverageRecord key={`${item.reservation_id}-${item.version}`} item={item} admin={admin} onSaved={records.reload} />)}</>;
}
function TransferHistory({ packageId, admin }: { packageId: string; admin: boolean }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const records = usePagedRecords<PackageTransfer>(`packages/${packageId}/lineage`); const href = (id: string) => admin ? `/admin/packages?package=${id}` : `/learn/packages/${id}`;
  const renewals = usePagedRecords<PackageDetail['renewal_page']['items'][number]>(`packages/${packageId}/renewals`);
  return <><section aria-label={copy.transfers}><h3>{copy.transfers}</h3><PackageReadState pending={records.items === null} {...records} />{records.items?.length === 0 && <p>{copy.noTransfers}</p>}<ul className={styles.list}>{records.items?.map(item => <li key={item.transfer_id}><dl className={styles.facts}><div><dt>{copy.transferQuantity}</dt><dd><bdi dir="auto">{credits(item.source_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.receivedQuantity}</dt><dd><bdi dir="auto">{credits(item.target_credit_quanta, uiLanguage)}</bdi></dd></div><div><dt>{copy.carryingValue}</dt><dd><bdi dir="auto">{money(item.value_minor, item.currency, uiLanguage)}</bdi></dd></div></dl><p><CairoTimestamp value={item.created_at} /></p><div className={styles.tools}><Link className={styles.link} href={href(item.source_package_id)}>{copy.openSource}</Link><Link className={styles.link} href={href(item.target_package_id)}>{copy.openTarget}</Link></div></li>)}</ul></section><section aria-label={copy.renewals}><h3>{copy.renewals}</h3><PackageReadState pending={renewals.items === null} {...renewals} />{renewals.items?.length === 0 && <p>{copy.noRenewals}</p>}<ul className={styles.list}>{renewals.items?.map(item => <li key={item.renewal_id}><p><CairoTimestamp value={item.created_at} /></p><div className={styles.tools}><Link className={styles.link} href={href(item.source_package_id)}>{copy.openSource}</Link><Link className={styles.link} href={href(item.target_package_id)}>{copy.openTarget}</Link></div></li>)}</ul></section></>;
}
