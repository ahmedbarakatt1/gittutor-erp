import type { CustomerEnrollment } from '../booking/queries';

type Funding = CustomerEnrollment['funding'];
type ReadyFunding = Extract<Funding, { integration_state: 'ready' }>;

/** A charge exists only once the price is accepted; before that the server reports nothing left to pay. */
export function depositReceived(funding: { integration_state: Funding['integration_state'] } & Partial<Pick<ReadyFunding, 'charge_id' | 'additional_required_minor' | 'reconciliation_state'>>) {
  return funding.integration_state === 'ready' && Boolean(funding.charge_id)
    && funding.additional_required_minor === 0 && funding.reconciliation_state === 'clear';
}

/** Funding cannot price a seat until a charge exists, so until then the booking's quoted deposit is shown. */
export function amountToConfirm(funding: { required_for_confirmation_minor: number } & Partial<Pick<ReadyFunding, 'charge_id'>>, depositMinor: number | undefined) {
  return !funding.charge_id && depositMinor !== undefined ? depositMinor : funding.required_for_confirmation_minor;
}
