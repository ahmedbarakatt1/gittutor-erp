import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import * as q from '../../src/modules/payments/queries';
import { paymentFixture } from '../helpers/payments';

test('GT-1406 ambiguous payment evidence stays owned and actionable without changing the paid balance', async () => {
  const f = await paymentFixture({ charge: 'enrollment' });
  try {
    // Two settled transfers of the same amount fit one receipt, so neither can be chosen safely.
    const account = await f.receiving();
    const transfers = [await f.transfer(account.id, 50000), await f.transfer(account.id, 50000)];
    const receipt = await f.receipt(account.versionId, 50000);
    const caseId = String(receipt.case_id);
    const reviewer = (await f.reviewer.auth.getUser()).data.user!.id;
    const held = async () => ({
      allocations: (await f.database.query('select count(*)::int n from finance_private.payment_allocations where charge_id=$1', [f.chargeId])).rows[0].n as number,
      charge: (await f.database.query('select finance_private.finance_charge_balance($1) data', [f.chargeId])).rows[0].data,
      available: await Promise.all(transfers.map(async transfer => (await f.database.query('select finance_private.finance_transfer_balance($1) data', [transfer.id])).rows[0].data.available_minor)),
      evidence: (await f.database.query('select count(*)::int n from app_private.receipt_evidence where receipt_id=$1', [receipt.receipt_id])).rows[0].n as number,
    });
    const before = await held();
    expect(before).toMatchObject({ allocations: 0, charge: { allocated_cash_minor: 0, receivable_minor: 50000 }, available: [50000, 50000], evidence: 1 });

    let version = 1;
    for (const decision of ['needs_information', 'escalated'] as const) {
      const claimed = await f.rpc('claim_review_case', { p_case_id: caseId, p_expected_version: version, p_idempotency_key: randomUUID() }, f.reviewer);
      const candidates = (await q.getReviewCase(f.reviewer, caseId)).candidate_transfers.items.map(row => row.transfer_id);
      expect(candidates).toEqual(expect.arrayContaining(transfers.map(transfer => transfer.id)));
      const reason = `Two matching transfers: ${decision}`;
      const decided = await f.rpc('decide_review_case', { p_case_id: caseId, p_decision: decision, p_reason: reason, p_expected_version: claimed.version, p_idempotency_key: randomUUID() }, f.reviewer);
      version = decided.version as number;
      expect((await f.database.query('select state, owner_id from app_private.review_cases where id=$1', [caseId])).rows).toEqual([{ state: decision, owner_id: reviewer }]);
      expect((await f.database.query("select reason, owner_id from app_private.review_case_events where case_id=$1 and event_type='decide_review_case' order by evidence_version, reason", [caseId])).rows).toContainEqual({ reason, owner_id: reviewer });
      expect((await q.listReviewCases(f.reviewer)).items.map(row => row.case_id)).toContain(caseId);
      expect(await held()).toEqual(before);
    }
  } finally { await f.close(); }
});

test('GT-508 a replaced receipt reaches the next reviewer as version two with both attachments kept', async () => {
  const f = await paymentFixture({ charge: 'enrollment' });
  try {
    const account = await f.receiving(), receipt = await f.receipt(account.versionId, 50000);
    const caseId = String(receipt.case_id), receiptId = String(receipt.receipt_id);
    const claim = await f.rpc('claim_review_case', { p_case_id: caseId, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
    await f.rpc('decide_review_case', { p_case_id: caseId, p_decision: 'needs_information', p_reason: 'The receipt image is unreadable', p_expected_version: claim.version, p_idempotency_key: randomUUID() }, f.reviewer);
    const original = (await q.listReceiptVersions(f.learner, receiptId)).items[0].file.file_id;
    const replacement = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: f.chargeId, uploaderId: f.learnerAccountId, learnerId: f.learnerId, chargeId: f.chargeId });
    await f.rpc('replace_receipt', { p_receipt_id: receiptId, p_file_id: replacement, p_reason: 'Readable replacement', p_expected_version: 1, p_idempotency_key: randomUUID() }, f.learner);

    // Another member of staff takes the case over.
    const reopened = (await f.database.query('select version, owner_id from app_private.review_cases where id=$1', [caseId])).rows[0];
    expect(reopened.owner_id).toBeNull();
    await f.rpc('claim_review_case', { p_case_id: caseId, p_expected_version: reopened.version, p_idempotency_key: randomUUID() });
    const detail = await q.getReviewCase(f.admin, caseId);
    expect(detail.case.current_evidence_version).toBe(2);
    const versions = (await q.listReceiptVersions(f.learner, receiptId)).items;
    expect(versions.map(row => [row.evidence_version, row.file.file_id, row.is_current]).sort()).toEqual([[1, original, false], [2, replacement, true]]);
    expect(detail.evidence_files.items.map(row => row.file_id).sort()).toEqual([original, replacement].sort());
    expect(detail.review_events.items.map(row => row.reason)).toContain('The receipt image is unreadable');
  } finally { await f.close(); }
});
