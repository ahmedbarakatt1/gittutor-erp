import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

// Opt-in only: creates a new restore database and private storage bucket.
it('GT-806 restores the checkpoint, replays the recorded settlement and retries without another posting', () => {
  const stdout = execFileSync(process.execPath, ['--import', 'tsx', '--conditions=react-server',
    'tools/recovery-rehearsal.ts', '--unknown-payout'], { encoding: 'utf8', timeout: 480_000 });
  const record = JSON.parse(stdout.trim().split('\n').at(-1)!);
  expect(record.result).toBe('passed');
  expect(record.run_id).toMatch(/^[a-f0-9-]{36}$/);
  const manifest = resolve('.local/recovery', record.run_id, 'manifest.json');
  expect(record.manifest).toBe(manifest);
  const run = JSON.parse(readFileSync(manifest, 'utf8'));
  expect(run).toMatchObject({ run_id: record.run_id, provider_mode: 'fake', exit_code: 0 });
  expect(run.business_tables_verified).toBeGreaterThan(0);
  expect(run.private_bytes_verified).toBeGreaterThan(0);
  const { checkpoint, post_checkpoint_source: source, after_reconciliation: replay, after_retry: retry } = run.payout;
  expect(checkpoint).toMatchObject({ state: 'unknown', confirmed_seats: 1, payout_journals: 0, cash_postings: 0 });
  expect(source).toMatchObject({ state: 'settled', confirmed_seats: 1, payout_journals: 1, cash_postings: 1 });
  expect(source.settled_minor).toBeGreaterThan(0);
  expect(source.cash_delta_minor).toBe(-source.settled_minor);
  expect(source.owed_minor).toBe(checkpoint.owed_minor - source.settled_minor);
  expect(replay).toEqual(source);
  expect(retry).toEqual(source);
  expect(run.payout.all_tables_unchanged_on_retry).toBe(true);
}, 500_000);
