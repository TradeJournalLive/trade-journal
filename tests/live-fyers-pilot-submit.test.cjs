'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { preparePilotOrder, submitApprovedPilot } = require('../scripts/live-fyers-pilot-submit.cjs');
const { openOrderJournal } = require('../scripts/live-order-journal.cjs');

const now = 150000;
const contract = 'NSE:NIFTY26NOV25250PE';
const ticket = { id: 'fixture-pilot', contract, limitPaise: 12500, stopOffsetPaise: 2000,
  targetOffsetPaise: 10000, maxPremiumPaise: 812500 };
const instrument = { symbol: contract, lotSize: 65, tickSizePaise: 5 };
const approval = { approvedAt: now - 10, expiresAt: now + 30000, ticket };
const snapshot = { ordersAt: now, positionsAt: now, reconciled: true, unresolvedOrder: false,
  brokerQuantity: 0, trackedQuantity: 0, confirmedStopQuantity: 0, workingOrder: false };
const base = { clock: () => now, enabled: true, instrument, approval, snapshot,
  appId: 'EXAMPLE-200', accessToken: 'synthetic-test-token' };

function fixtureJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fyers-pilot-submit-'));
  const file = join(dir, 'journal.sqlite');
  let journal = openOrderJournal(file);
  t.after(() => { journal?.close(); rmSync(dir, { force: true, recursive: true }); });
  return { get: () => journal, reopen() {
    journal.close(); journal = null; journal = openOrderJournal(file); return journal;
  } };
}

test('only one instrument lot is mapped with aligned prices, broker exits and a premium cap', () => {
  const { intent, payload } = preparePilotOrder(ticket, instrument);
  assert.equal(payload.qty, 65);
  assert.equal(payload.limitPrice, 125);
  assert.equal(payload.stopLoss, 20);
  assert.equal(payload.takeProfit, 100);
  assert.equal(intent.brokerTag, '1:' + payload.orderTag);
  assert.match(payload.orderTag, /^[a-z0-9]{30}$/i);
  assert.throws(() => preparePilotOrder({ ...ticket, limitPaise: 12501 }, instrument), /INVALID/);
  assert.throws(() => preparePilotOrder({ ...ticket, maxPremiumPaise: 812499 }, instrument), /CAP_EXCEEDED/);
  assert.throws(() => preparePilotOrder({ ...ticket, stopOffsetPaise: 12500 }, instrument), /INVALID/);
  assert.throws(() => preparePilotOrder(ticket, { ...instrument, symbol: 'NSE:SBIN-EQ' }), /INVALID/);
});

test('disabled, expired, working order, and stale snapshots do not make a broker request', async t => {
  const journal = fixtureJournal(t).get();
  let calls = 0;
  const input = { ...base, journal, fetcher: async () => { calls++; } };
  await assert.rejects(submitApprovedPilot({ ...input, enabled: undefined }), /PILOT_DISABLED/);
  await assert.rejects(submitApprovedPilot({ ...input, approval: { ...approval, expiresAt: now } }), /APPROVAL_EXPIRED/);
  await assert.rejects(submitApprovedPilot({ ...input, snapshot: { ...snapshot, workingOrder: true } }), /WORKING_ORDER_PRESENT/);
  await assert.rejects(submitApprovedPilot({ ...input, snapshot: { ...snapshot, positionsAt: now - 5001 } }), /SNAPSHOT_STALE/);
  assert.equal(calls, 0);
  assert.equal(journal.get('pilot:' + ticket.id), null);
});

test('an accepted response has an ID but proves neither a fill nor protection', async t => {
  const journal = fixtureJournal(t).get();
  const calls = [];
  const result = await submitApprovedPilot({ ...base, journal, fetcher: async (url, options) => {
    assert.equal(journal.get('pilot:' + ticket.id).status, 'SUBMITTING');
    calls.push({ url, method: options.method, body: JSON.parse(options.body), redirect: options.redirect });
    return { ok: true, json: async () => ({ s: 'ok', code: 1101, id: '12345678' }) };
  } });
  assert.deepEqual(calls, [{ url: 'https://api-t1.fyers.in/api/v3/orders/sync', method: 'POST',
    redirect: 'error', body: preparePilotOrder(ticket, instrument).payload }]);
  assert.equal(result.acknowledged, true);
  assert.equal(result.order.brokerId, '12345678');
  assert.equal(result.order.filled, 0);
  assert.equal(result.order.status, 'RECONCILE_REQUIRED');
  assert.equal(result.executed, 'UNVERIFIED');
  assert.equal(result.protection, 'UNVERIFIED');
});

test('a lost response is reconciled rather than sent again after restart', async t => {
  const storage = fixtureJournal(t);
  let calls = 0;
  const input = { ...base, fetcher: async () => { calls++; throw Error('fake disconnect'); } };
  const result = await submitApprovedPilot({ ...input, journal: storage.get() });
  assert.equal(result.acknowledged, false);
  const journal = storage.reopen();
  assert.equal(journal.get('pilot:' + ticket.id).status, 'RECONCILE_REQUIRED');
  await assert.rejects(submitApprovedPilot({ ...input, journal }), /DUPLICATE_ORDER_INTENT/);
  assert.equal(calls, 1);
});
