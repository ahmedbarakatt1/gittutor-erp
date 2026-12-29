import { describe, expect, test } from 'vitest';
import { offerChoices } from '../../src/modules/private-groups/offers';

const offer = (offer_id: string, group_size: 2 | 3 | 4, duration_minutes = 60) =>
  ({ offer_id, subject_id: 'subject', subject: 'Calculus', group_size, duration_minutes, price_minor: 55000 });

describe('offers staff choose from', () => {
  test('lists the requested size first', () => {
    const choices = offerChoices([offer('aaaaaaaa-1', 2), offer('bbbbbbbb-2', 3)], 3);
    expect(choices.map(choice => choice.group_size)).toEqual([3, 2]);
  });
  test('tells apart offers that would read the same', () => {
    const choices = offerChoices([offer('aaaaaaaa-1', 2), offer('bbbbbbbb-2', 2), offer('cccccccc-3', 2, 90)], 2);
    expect(choices.map(choice => choice.reference)).toEqual(['aaaaaaaa', 'bbbbbbbb', null]);
  });
});
