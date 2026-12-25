import { expect, test } from 'vitest';
import catalogue from '../../fixtures/acceptance-cases.json';
import fixtures from '../../fixtures/domain-scenarios.json';

function money(value: unknown, path = ''): void {
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(obj)) {
    const location = `${path}/${key}`;
    if (child && typeof child === 'object') money(child, location);
    else if (key.endsWith('_minor') || path.includes('/money_minor')) {
      if (key === 'private_seat_price_minor' && path.startsWith('fixtures/policies/') && child === null) continue;
      if (path.startsWith('GT-1205/scenario/variants/') && obj.valid === false && key === 'fee_minor') continue;
      if (path.startsWith('GT-1008/scenario/variants/') && child === null &&
        ((obj.spend_state === 'missing' && ['spend_minor', 'expected_cac_minor'].includes(key)) ||
        (obj.new_students === 0 && key === 'expected_cac_minor'))) continue;
      expect(Number.isSafeInteger(child), location).toBe(true);
    }
  }
}

test('GT-1603 preserves the operational cases, synthetic domains, references and monetary oracles', () => {
  const { cases } = catalogue;
  const expected = [7, 8, 7, 7, 9, 8, 7, 7, 8, 8, 8].flatMap((size, i) =>
    Array.from({ length: size }, (_, j) => `GT-${(i + 1) * 100 + j + 1}`));
  const original = cases.filter(c => c.source_case_id !== null);
  expect(original).toHaveLength(84);
  expect(original.map(c => c.id).sort()).toEqual(expected.sort());
  for (const item of original) expect(item.id).toBe(`GT-${item.source_case_id}`);
  expect(new Set(cases.map(c => c.id)).size).toBe(cases.length);
  const requirements = new Set(Array.from({ length: 18 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`));
  expect(new Set(cases.map(c => c.requirement_id))).toEqual(requirements);
  const layers = ['unit', 'sql_integration', 'sql_concurrency', 'http_authorization', 'e2e', 'provider_contract', 'recovery'];
  expect(new Set(catalogue.layer_enum)).toEqual(new Set(layers));
  const scenarios = new Set(fixtures.scenarios.map(s => s.id));
  expect(scenarios.size).toBe(fixtures.scenarios.length);
  for (const c of cases) {
    expect(c.id).toMatch(/^GT-\d+$/);
    expect(c.owning_task).toMatch(/^T(0[1-9]|1[0-3])$/);
    expect(['P0', 'P1', 'P2']).toContain(c.priority);
    for (const id of c.related_requirement_ids) expect(requirements.has(id)).toBe(true);
    for (const layer of [c.layer, ...c.supporting_layers]) expect(layers).toContain(layer);
    for (const id of c.scenario.fixture_ids) expect(scenarios.has(id)).toBe(true);
    money(c, c.id);
  }
  expect(fixtures.fixture_status).toBe('synthetic_specification');
  expect(fixtures.actors.length).toBeGreaterThan(0);
  for (const actor of fixtures.actors) expect(actor.email).toMatch(/^[^@\s]+@example\.test$/);
  money(fixtures, 'fixtures');
});
