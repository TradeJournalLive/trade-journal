'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openOrderJournal } = require('../scripts/live-order-journal.cjs');
const { createFyersOrderRehearsal, fyersOrderPayload } = require('../scripts/live-fyers-order-rehearsal.cjs');

const contract = 'NSE:NIFTY26NOV25250CE';
const instrument = { symbol: contract, lotSize: 65, tickSizePaise: 5 };
const intent = { id: 'fixture-hams-buy', mode: 'REHEARSAL', contract, quantity: 130,
  side: 'BUY', fyersType: 1, limitPricePaise: 12305 };
const now = 20000;
const readiness = { ordersAt: now, positionsAt: now, reconciled: true, unresolvedOrder: false,
  brokerQuantity: 0, trackedQuantity: 0, confirmedStopQuantity: 0, workingOrder: false };
const book = row => ({ code: 200, s: 'ok', orderBook: [row] });
function row(payload, id, status, filledQty, remainingQuantity) {
  const { symbol, qty, type, side, productType, orderTag, limitPrice, stopPrice, offlineOrder } = payload;
  return { id, status, filledQty, remainingQuantity, symbol, qty, type, side, productType,
    orderTag: '1:' + orderTag, limitPrice, stopPrice, offlineOrder, orderValidity: 'DAY' };
}

test('payload validates lot and tick sizes and refuses non-rehearsal intents', () => {
  const { payload, journalIntent } = fyersOrderPayload(intent, instrument);
  assert.equal(payload.limitPrice, 123.05);
  assert.match(payload.orderTag, /^[a-z0-9]{30}$/i);
  assert.equal(journalIntent.brokerTag, '1:' + payload.orderTag);
  assert.deepEqual(fyersOrderPayload(intent, instrument).payload, payload);
  for (const change of [{ quantity: 131 }, { limitPricePaise: 12306 }, { side: 'SELL' }]) {
    assert.throws(() => fyersOrderPayload({ ...intent, ...change }, instrument), /INVALID_FYERS_REHEARSAL_ORDER/);
  }
  assert.throws(() => fyersOrderPayload({ ...intent, mode: 'LIVE' }, instrument), /REHEARSAL_ONLY/);
});

test('acknowledgement is not a fill; an ambiguous stop is not duplicated after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fyers-rehearsal-'));
  const file = join(dir, 'orders.sqlite');
  let journal = openOrderJournal(file);
  t.after(() => { journal?.close(); rmSync(dir, { recursive: true, force: true }); });
  const requests = [];
  const create = () => createFyersOrderRehearsal({ journal, clock: () => now, simulateSubmit: async payload => {
    requests.push(payload);
    if (payload.type === 4) throw Error('mock timeout after acceptance');
    return { s: 'ok', code: 1101, id: '12345' };
  } });
  let runner = create();
  await assert.rejects(runner.entry(intent, instrument, { ...readiness, ordersAt: now - 6000 }), /STALE/);
  assert.equal(requests.length, 0);
  const accepted = await runner.entry(intent, instrument, readiness);
  assert.equal(accepted.orderSubmission, false);
  assert.equal(accepted.order.status, 'RECONCILE_REQUIRED');
  assert.equal(accepted.order.brokerId, '12345');
  assert.equal(accepted.order.filled, 0);
  await assert.rejects(runner.protect(intent.id, { triggerPricePaise: 10000, limitPricePaise: 9900 }, instrument), /FILL_REQUIRED/);

  const partial = runner.reconcile(intent.id, book(row(requests[0], '12345', 6, 65, 65)), 1);
  assert.equal(partial.order.filled, 65);
  const prices = { triggerPricePaise: 10000, limitPricePaise: 9900 };
  const stop = await runner.protect(intent.id, prices, instrument);
  assert.equal(stop.order.status, 'RECONCILE_REQUIRED');
  assert.equal(requests[1].qty, 65);
  journal.close();
  journal = null;
  journal = openOrderJournal(file);
  runner = create();
  assert.equal(journal.get('stop:' + intent.id).status, 'RECONCILE_REQUIRED');
  await assert.rejects(runner.protect(intent.id, prices, instrument), /DUPLICATE_ORDER_INTENT/);
  const pending = runner.reconcile('stop:' + intent.id, book(row(requests[1], '67890', 6, 0, 65)), 1);
  assert.equal(pending.order.status, 'WORKING');
  assert.equal(requests.length, 2);
});
