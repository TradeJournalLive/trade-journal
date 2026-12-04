'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HamsJournal, shouldProbeHamsOwnership, confirmedPendingHamsLease } = require('../scripts/hams-journal.cjs');
const { createWorkerDiagnostics } = require('../scripts/worker-diagnostics.cjs');
const { incidentReport, observedRequest } = require('../scripts/paper-incident-report.cjs');

test('an ownership incident remains immutable when its in-flight HTTP request finishes', async t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'hams-ownership-incident-'));
  const journal = new HamsJournal(directory, 'synthetic-owner');
  t.after(() => { journal.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const at = Date.parse('2026-12-04T05:53:47.537Z');
  const diagnostics = createWorkerDiagnostics({ emit() {}, clock: () => at, storagePath: directory });
  const savedAt = new Date(at).toISOString();
  const position = { signalId: 'synthetic-signal', openedAt: '2026-12-04T04:42:05.000Z', entry: 140, quantity: 65 };
  const snapshot = { owner: 'synthetic-owner', state: { enabled: true, balance: 1000000, nextLots: 1,
    trades: [], seen: [], position, status: 'RECOVERY_REVIEW_REQUIRED' }, decisions: [], incidents: [], savedAt };
  journal.initialize(snapshot);
  let respond;
  const response = new Promise(resolve => { respond = resolve; });
  const request = observedRequest(diagnostics, 'SUPABASE', 'supabase.http',
    'https://example.test/rest/v1/tradingview_signal_events', { method: 'PATCH' }, () => response);
  const incident = { id: 'synthetic-pause', signalId: position.signalId, at: savedAt, position,
    status: 'OPEN_POSITION_REQUIRES_REVIEW', diagnostic: diagnostics.incident() };
  incident.report = incidentReport('hams', incident);
  const before = journal.save({ ...snapshot, incidents: [incident] });
  const ledgerBefore = journal.pending().find(r => r.record.type === 'INCIDENT');

  respond(new Response('[]', { headers: { 'sb-request-id': 'synthetic-request-id' } }));
  await request;
  const after = journal.save({ ...snapshot, incidents: [incident] });

  assert.deepEqual(after.incidents, before.incidents);
  assert.deepEqual(after.state.position, position);
  assert.deepEqual(after.state.trades, []);
  assert.deepEqual(journal.pending().filter(r => r.record.type === 'INCIDENT'), [ledgerBefore]);
  assert.equal(diagnostics.incident().last['supabase.http'].request.requestId, 'synthetic-request-id');
  assert.equal(diagnostics.incident().last['supabase.http'].request.localRequestId,
    after.incidents[0].report.evidence.active[0].request.localRequestId);
  assert.equal(after.incidents[0].report.evidence.active[0].request.requestId, undefined);
});

test('the optional read-back runs once per slow attempt and only near the original deadline', () => {
  const ack = Date.parse('2026-12-04T05:53:37.517Z');
  const at = '2026-12-04T05:53:42.255Z';
  assert.equal(shouldProbeHamsOwnership(undefined, ack, ack + 7000), false);
  assert.equal(shouldProbeHamsOwnership({ at }, ack, ack + 6999), false);
  assert.equal(shouldProbeHamsOwnership({ at }, ack, ack + 7000), true);
  assert.equal(shouldProbeHamsOwnership({ at, probed: true }, ack, ack + 8000), false);
  assert.equal(shouldProbeHamsOwnership({ at }, ack, ack + 10000), false);
});

test('only a timely acknowledgement of this exact write from the same owner can renew it', () => {
  const ack = Date.parse('2026-12-04T05:53:37.517Z');
  const at = '2026-12-04T05:53:42.255Z';
  const owner = 'same-worker';
  const row = received_at => ({ data: { worker_id: owner, received_at } });
  const verify = (result, now = ack + 8500) => confirmedPendingHamsLease(result, owner, at, ack, now);
  assert.equal(verify(row(at)), at);
  assert.equal(verify(row(new Date(ack).toISOString())), null);
  assert.equal(verify(row(new Date(Date.parse(at) + 1).toISOString())), null);
  assert.equal(verify(row(at), ack + 10000), null);
  assert.equal(verify({ data: { worker_id: 'different-worker', received_at: at } }), null);
  assert.equal(verify({ error: Error('request timed out') }), null);
  assert.equal(verify({ data: null }), null);
});
