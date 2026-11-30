'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openOrderJournal } = require('../scripts/live-order-journal.cjs');
const { mapFyersOrderBook, reconcileFyersOrder } = require('../scripts/live-fyers-orderbook.cjs');

const contract = 'NSE:FIXTURE-OPTION';
const entry = { id: 'entry-1', contract, quantity: 65, side: 'BUY', productType: 'INTRADAY',
  brokerTag: '1:fixture-entry', fyersType: 1, limitPrice: 100 };
const stop = { id: 'stop-1', contract, quantity: 20, side: 'SELL', productType: 'INTRADAY',
  brokerTag: '1:fixture-stop', fyersType: 4, triggerPrice: 80, limitPrice: 79 };
const entryRow = { id: 'broker-entry', symbol: contract, qty: 65, side: 1, productType: 'INTRADAY',
  orderTag: entry.brokerTag, type: 1, limitPrice: 100, status: 6, filledQty: 20, remainingQuantity: 45 };
const stopRow = { id: 'broker-stop', symbol: contract, qty: 20, side: -1, productType: 'INTRADAY',
  orderTag: stop.brokerTag, type: 4, stopPrice: 80, limitPrice: 79, orderValidity: 'DAY',
  offlineOrder: false, status: 6, filledQty: 0, remainingQuantity: 20 };
const book = (...orderBook) => ({ s: 'ok', code: 200, orderBook });

test('a submit acknowledgement is not an order-book observation', () => {
  assert.throws(() => mapFyersOrderBook({ s: 'ok', code: 200, id: entryRow.id },
    { intent: entry, sequence: 1 }), /FYERS_ORDER_BOOK_UNAVAILABLE/);
});

test('maps documented FYERS statuses and cumulative partial fills', () => {
  for (const [status, filledQty, remainingQuantity, expected] of [
    [1, 20, 0, 'CANCELLED'], [2, 65, 0, 'FILLED'], [5, 0, 0, 'REJECTED'],
    [6, 20, 45, 'WORKING'], [7, 20, 0, 'CANCELLED']
  ]) {
    assert.deepEqual(mapFyersOrderBook(book({ ...entryRow, status, filledQty, remainingQuantity }),
      { intent: entry, sequence: 1 }), { type: 'BROKER_SNAPSHOT', intentId: entry.id,
      brokerId: entryRow.id, sequence: 1, status: expected, filled: filledQty });
  }
});

test('ambiguous, unrelated, or inconsistent orders fail closed', () => {
  const options = { intent: entry, sequence: 1 };
  assert.throws(() => mapFyersOrderBook(book(entryRow, { ...entryRow, id: 'another' }), options), /AMBIGUOUS/);
  assert.throws(() => mapFyersOrderBook(book(entryRow), { ...options, brokerId: 'another' }), /NOT_FOUND/);
  for (const patch of [{ symbol: 'NSE:OTHER' }, { qty: 20 }, { side: -1 }, { productType: 'CNC' }, { type: 2 }]) {
    assert.throws(() => mapFyersOrderBook(book({ ...entryRow, ...patch }), options), /ORDER_MISMATCH/);
  }
  for (const patch of [{ remainingQuantity: 44 }, { filledQty: '20' }, { status: 2 }, { status: 5 }]) {
    assert.throws(() => mapFyersOrderBook(book({ ...entryRow, ...patch }), options), /QUANTITY_MISMATCH/);
  }
  assert.throws(() => mapFyersOrderBook(book({ ...entryRow, status: 3 }), options), /STATUS_UNKNOWN/);
});

test('stop reconciliation after journal restart uses broker read-back, not the old local status', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fyers-orderbook-'));
  const file = join(dir, 'orders.sqlite');
  let journal = openOrderJournal(file);
  t.after(() => { journal?.close(); rmSync(dir, { recursive: true, force: true }); });
  journal.create(entry);
  journal.apply(entry.id, { type: 'SUBMISSION_STARTED' });
  assert.equal(reconcileFyersOrder(journal, entry.id, book(entryRow), { sequence: 1 }).filled, stop.quantity);
  journal.create(stop);
  journal.apply(stop.id, { type: 'SUBMISSION_STARTED' });
  journal.apply(stop.id, { type: 'SUBMISSION_UNKNOWN' });
  journal.close();
  journal = null;
  journal = openOrderJournal(file);

  for (const [patch, error] of [[{ status: 4 }, /IN_TRANSIT/], [{ stopPrice: 81 }, /STOP_MISMATCH/],
    [{ offlineOrder: true }, /STOP_MISMATCH/], [{ orderValidity: 'IOC' }, /STOP_MISMATCH/],
    [{ limitPrice: 80 }, /LIMIT_MISMATCH/]]) {
    assert.throws(() => reconcileFyersOrder(journal, stop.id, book({ ...stopRow, ...patch }), { sequence: 1 }), error);
    assert.equal(journal.get(stop.id).status, 'RECONCILE_REQUIRED');
  }
  const readBack = reconcileFyersOrder(journal, stop.id, book(stopRow), { sequence: 2 });
  assert.equal(readBack.status, 'WORKING');
  assert.equal(readBack.brokerId, stopRow.id);
  assert.equal(readBack.filled, 0);
  assert.throws(() => reconcileFyersOrder(journal, stop.id, book(stopRow),
    { brokerId: 'other-stop', sequence: 3 }), /ORDER_MISMATCH/);
  const expired = reconcileFyersOrder(journal, stop.id, book({ ...stopRow, status: 7 }), { sequence: 3 });
  assert.equal(expired.status, 'CANCELLED');
  assert.equal(reconcileFyersOrder(journal, stop.id, book(stopRow), { sequence: 2 }).status, 'CANCELLED');
});
