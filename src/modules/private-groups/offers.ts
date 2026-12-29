import type { PrivateGroupOptions } from './queries';

type Offer = PrivateGroupOptions['offers'][number];

/** Requested size first; offers that would read the same carry the start of their reference so staff can tell them apart. */
export function offerChoices(offers: Offer[], requestedSize: number) {
  const reading = (offer: Offer) => [offer.subject, offer.group_size, offer.duration_minutes, offer.price_minor].join('|');
  const readings = offers.map(reading);
  return [...offers]
    .sort((a, b) => Number(b.group_size === requestedSize) - Number(a.group_size === requestedSize))
    .map(offer => ({ ...offer, reference: readings.indexOf(reading(offer)) === readings.lastIndexOf(reading(offer)) ? null : offer.offer_id.slice(0, 8) }));
}
