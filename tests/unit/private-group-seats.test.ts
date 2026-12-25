import { describe, expect, test } from 'vitest';
import { allPlacesLapsed } from '../../src/modules/private-groups/seats';

const seats = (...states: string[]) => states.map(state => ({ state }));

describe('lapsed private group places', () => {
  test('are reported when every place expired, as they do together at the start', () => {
    expect(allPlacesLapsed(seats('expired', 'expired', 'expired'))).toBe(true);
  });
  test('are not reported for one lapsed addition while the friends still hold their places', () => {
    expect(allPlacesLapsed(seats('held', 'held', 'expired'))).toBe(false);
  });
  test('are not reported when places were only released', () => {
    expect(allPlacesLapsed(seats())).toBe(false);
  });
});
