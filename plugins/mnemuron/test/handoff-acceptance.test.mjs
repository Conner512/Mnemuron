import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as codex from '../scripts/sync-protocol.mjs';
import * as openclaw from '../../../adapters/openclaw/dist/sync-protocol.mjs';

for (const [kind, sync] of [['receipt', codex], ['injection', openclaw]]) {
  const receipt = kind === 'receipt';
  const id = receipt ? 'receipt_event_id' : 'event_id';
  const history = receipt ? 'receipts' : 'attempts';
  const method = receipt ? 'delivery_method' : 'injection_method';
  const identity = {
    [receipt ? 'receipt_id' : 'attempt_id']: 'attempt',
    session_id: 'session', workstream_id: 'workstream', turn_id: 'turn', [method]: 'synthetic',
  };
  const scope = { resume_id: 'resume', preview_version: 1 };
  const occurred_at = '2040-01-01T00:00:00.000Z';
  const item = { resume_id: scope.resume_id, payload: {
    ...identity, [id]: 'ack', phase: 'acknowledged', occurred_at, preview_version: scope.preview_version,
  } };
  const attempt = { ...identity, [id + 's']: ['first', 'ack'], acknowledged_at: occurred_at, ack_complete: true };
  const valid = { inserted: 0, duplicate: 1, [id]: 'ack', delivery: { ...scope, [history]: [attempt] } };

  test(kind + ' requires exactly one matching attempt and a typed write result', () => {
    sync.validateAcceptance(kind, item, valid);
    const wrong = [
      { inserted: 2, duplicate: -1 }, { inserted: null }, { inserted: false },
      ...[null, {}, [null], [attempt, attempt],
        [{ ...attempt, [id + 's']: 'other-ack' }], [{ ...attempt, [id + 's']: ['ack', 'ack'] }],
        [{ ...attempt, [method]: 'another' }], [{ ...attempt, ack_complete: false }],
      ].map(rows => ({ delivery: { ...scope, [history]: rows } })),
    ];
    for (const patch of wrong) {
      assert.throws(() => sync.validateAcceptance(kind, item, { ...valid, ...patch }),
        error => error.errorCode === 'RECEIPT_MISMATCH', JSON.stringify(patch));
    }
  });

  test(kind + ' preserves mismatched ACK bytes and blocks automatic retry after rediscovery', async t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mnemuron-handoff-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'ack.json');
    sync.immutableEnvelope(file, item);
    const original = readFileSync(file);
    const entries = () => sync.queueItems(root, kind);
    let calls = 0, reported = 0;
    const run = () => sync.flushQueue(entries(), {
      root, credential: 'synthetic',
      send: () => {
        calls++;
        return { ...valid, delivery: { ...scope, [history]: [{ ...attempt, [id + 's']: 'other-ack' }] } };
      },
      accepted: () => { reported++; },
    });
    for (let i = 0; i < 2; i++) {
      assert.equal((await run()).flushed, 0);
      assert.equal(sync.queueState(entries()[0]).state, 'blocked_reconciliation');
      assert.deepEqual(readFileSync(file), original);
    }
    assert.equal(calls, 1);
    assert.equal(reported, 0);
  });
}

test('OpenClaw never injects a replayed declaration for a terminal attempt', () => {
  const identity = { attempt_id: 'synthetic', session_id: 'session', turn_id: 'turn', workstream_id: 'work', injection_method: 'host' };
  const item = { resume_id: 'resume', payload: {
    ...identity, event_id: 'first', phase: 'injected', preview_version: 1, occurred_at: '2040-01-01T00:00:00Z',
  } };
  const attempt = { ...identity, event_ids: ['first'], status: 'in_flight', ack_complete: false, injected_at: item.payload.occurred_at };
  const reply = { inserted: 0, duplicate: 1, event_id: 'first', delivery: {
    resume_id: item.resume_id, preview_version: 1, attempts: [attempt],
  } };
  openclaw.validateAcceptance('injection', item, reply);
  attempt.status = 'failed';
  attempt.failed_at = '2040-01-01T00:00:01Z';
  attempt.event_ids.push('failure');
  assert.throws(() => openclaw.validateAcceptance('injection', item, reply), { errorCode: 'RECEIPT_MISMATCH' });
});

test('delivery without a turn agrees with the stored null, but still needs a declared method', () => {
  const scope = { resume_id: 'synthetic', preview_version: 1 };
  const identity = { receipt_id: 'first', workstream_id: 'branch', session_id: 'session', delivery_method: 'host' };
  const item = { resume_id: scope.resume_id, payload: {
    ...identity, preview_version: 1, receipt_event_id: 'event', phase: 'delivered', occurred_at: '2040-01-01T00:00:00Z',
  } };
  const status = { status: 'in_flight', ack_complete: false };
  const row = { ...identity, ...status, turn_id: null, delivered_at: item.payload.occurred_at, receipt_event_ids: ['event'] };
  const result = { inserted: 1, duplicate: 0, receipt_event_id: 'event', delivery: {
    ...scope, ...status, receipts: [row], latest_receipt: row,
  } };
  codex.validateAcceptance('receipt', item, result);
  delete row.delivery_method;
  delete item.payload.delivery_method;
  assert.throws(() => codex.validateAcceptance('receipt', item, result), { errorCode: 'RECEIPT_MISMATCH' });
});
