import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const migrationDirectory = resolve('supabase/migrations');
const ownerPattern = /alter\s+(?:function|procedure)\s+(?:if\s+exists\s+)?((?:api|app_private|finance_private)\.[A-Za-z0-9_]+)\s*\([^;]*?\)\s+owner\s+to\s+git_tutor_commands\b/gi;

function migrationFiles() {
  return readdirSync(migrationDirectory).filter(name => /^\d{14}_.+\.sql$/.test(name)).sort();
}

function ownerTransfers(sql: string) {
  return [...sql.matchAll(ownerPattern)].map(match => ({
    schema: match[1].split('.')[0],
    index: match.index ?? 0,
  }));
}

function createsSchema(sql: string, schema: string, index: number) {
  const created = new RegExp(`\\bcreate\\s+schema(?:\\s+if\\s+not\\s+exists)?\\s+([^;]*\\b${schema}\\b[^;]*);`, 'gi');
  return [...sql.matchAll(created)].some(match => (match.index ?? 0) < index);
}

function grantCovers(sql: string, schema: string, index: number) {
  const grant = new RegExp(`\\bgrant\\s+create\\s+on\\s+schema\\s+([^;]*\\b${schema}\\b[^;]*)\\s+to\\s+([^;]*\\bgit_tutor_commands\\b[^;]*);`, 'gi');
  return createsSchema(sql, schema, index) || [...sql.matchAll(grant)].some(match => (match.index ?? 0) < index);
}

function revokedBeforeEnd(sql: string, schema: string) {
  return new RegExp(`\\brevoke\\s+create\\s+on\\s+schema\\s+[^;]*\\b${schema}\\b[^;]*\\s+from\\s+[^;]*\\bgit_tutor_commands\\b[^;]*;`, 'i').test(sql);
}

// 20261209150000 is the last migration in the last green application CI run.
// Review every later owner transfer. Production has not applied these files.
const reviewedFrom = '20261209150000';

test('every command-role owner transfer has a temporary schema CREATE grant revoked before the migration ends', () => {
  const violations = migrationFiles().filter(file => file.split('_')[0] > reviewedFrom).flatMap(file => {
    const sql = readFileSync(resolve(migrationDirectory, file), 'utf8');
    const schemas = [...new Set(ownerTransfers(sql).filter(transfer => !grantCovers(sql, transfer.schema, transfer.index)).map(transfer => transfer.schema))];
    const retained = [...new Set(ownerTransfers(sql).map(transfer => transfer.schema))].filter(schema => !revokedBeforeEnd(sql, schema));
    return [...schemas.map(schema => `${file}: missing CREATE grant on ${schema}`), ...retained.map(schema => `${file}: CREATE grant on ${schema} is not revoked`)];
  });
  expect(violations).toEqual([]);
});
