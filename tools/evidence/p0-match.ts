export type Check = { file: string; title: string; layers: string[]; projects?: string[] };
export type Plan = { checks: Check[]; gap?: string };
export type Row = { file: string; title: string; project?: string; status: string; assertions: number; retry?: number };
export type Correlation = { status: 'passed' | 'blocked'; assertion_count: number; reasons: string[] };

const integrationLayers = new Set(['sql_integration', 'sql_concurrency', 'http_authorization', 'provider_contract', 'recovery']);

/** The layer is derived from the actual path, never from a handoff's wording. */
function layerAllowed(file: string, layer: string) {
  if (file.startsWith('tests/e2e/')) return layer === 'e2e';
  if (file.startsWith('tests/unit/')) return layer === 'unit';
  if (file.startsWith('tests/integration/')) return integrationLayers.has(layer);
  if (file === 'tools/evidence/p0-seed.test.ts') return layer === 'sql_integration';
  return file === 'tools/evidence/p0-recovery.test.ts' && ['recovery', 'sql_integration'].includes(layer);
}

/**
 * Fails closed. Every required layer needs at least one exact check, every check needs one clean
 * non-skipped result per required project, and unresolved gaps remove eligibility.
 */
export function correlate(plan: Plan, required: string[], rows: Row[]): Correlation {
  const reasons: string[] = [];
  let assertionCount = 0;
  if (plan.gap?.trim()) reasons.push('gap');
  if (!plan.checks.length) reasons.push('no checks');
  if (!required.length || new Set(required).size !== required.length) reasons.push('invalid layers');
  const identities = new Set<string>();
  const covered = new Set<string>();
  for (const check of plan.checks) {
    const identity = `${check.file}\0${check.title}`;
    if (identities.has(identity)) reasons.push(`duplicate:${check.title}`);
    identities.add(identity);
    if (!check.title.trim() || check.file.includes('..') || check.file.includes('\\') || !check.layers.length) reasons.push(`invalid:${check.title}`);
    if (check.layers.some(layer => !layerAllowed(check.file, layer))) reasons.push(`layer:${check.file}`);
    for (const layer of check.layers) covered.add(layer);
    const projects = check.file.startsWith('tests/e2e/') ? ['desktop', 'mobile'] : ['default'];
    if (check.projects && (check.projects.length !== projects.length || !projects.every(p => check.projects!.includes(p)))) {
      reasons.push(`projects:${check.title}`);
    }
    const candidates = rows.filter(row => row.file === check.file && row.title === check.title);
    if (candidates.length !== projects.length) reasons.push(`count:${check.title}`);
    for (const project of projects) {
      const matches = candidates.filter(row => (row.project ?? 'default') === project);
      if (matches.length !== 1) { reasons.push(`results:${project}:${check.title}:${matches.length}`); continue; }
      const [row] = matches;
      if (row.status !== 'passed' || (row.retry ?? 0) !== 0 || !Number.isSafeInteger(row.assertions) || row.assertions < 1) reasons.push(`outcome:${project}:${check.title}`);
      else assertionCount += row.assertions;
    }
  }
  for (const layer of required) if (!covered.has(layer)) reasons.push(`missing-layer:${layer}`);
  return reasons.length ? { status: 'blocked', assertion_count: 0, reasons } : { status: 'passed', assertion_count: assertionCount, reasons };
}
