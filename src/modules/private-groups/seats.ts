/** Held places expire together when the session starts; one expired place beside held ones is a lapsed addition. */
export function allPlacesLapsed(seats: { state: string }[]) {
  return seats.some(seat => seat.state === 'expired') && !seats.some(seat => seat.state === 'held' || seat.state === 'confirmed');
}
