'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePilotFillLevels } = require('../scripts/live-fyers-pilot-fill-levels.cjs');

const contract = { symbol: 'NSE:NIFTY26D0825750PE', productType: 'INTRADAY', side: 1 };
const entry = { ...contract, id: '12345678', type: 1, qty: 65, filledQty: 65 };
const config = { tickPaise: 5, limitPaise: 14500, stopOffsetPaise: 200, targetOffsetPaise: 1000 };
const fill = (tradePrice, tradedQty = 65, tradeNumber = '101') =>
  ({ ...contract, tradeNumber, orderNumber: entry.id, tradePrice, tradedQty });
const calculate = (tradeBook, order = entry) => calculatePilotFillLevels({ s: 'ok', code: 200, tradeBook }, order, config);
const expected = (averageFillPaise, quantity = 65) => ({
  status: 'EXPECTED_LEVELS', quantity, averageFillPaise,
  stopTriggerPaise: averageFillPaise - 200, targetPaise: averageFillPaise + 1000
});

test('uses the actual entry price rather than the limit price', () => {
  assert.deepEqual(calculate([fill(142)]), expected(14200));
  assert.deepEqual(calculate([fill(138.25)]), expected(13825));
});

test('weights fills by quantity, ignoring trades from a different order', () => {
  assert.deepEqual(calculate([fill(141.60, 25), fill(142.25, 40, '102'),
    { ...fill(143), orderNumber: '88888888' }]), expected(14200));
});

test('returns expected levels for the filled quantity only', () => {
  assert.deepEqual(calculate([fill(142, 20)], { ...entry, filledQty: 20 }), expected(14200, 20));
  assert.equal(calculate([fill(142, 20)]).status, 'FILL_QUANTITY_MISMATCH');
});

test('does not silently round a weighted average that falls between ticks', () => {
  assert.equal(calculate([fill(142, 50), fill(142.05, 15, '102')]).status, 'AVERAGE_FILL_OFF_TICK');
});

test('does not accept duplicate fills, wrong contracts or executions outside the cap', () => {
  for (const trades of [[fill(142, 25), fill(142, 40)], [{ ...fill(142), symbol: 'NSE:NIFTY26D0825750CE' }],
    [fill(145.05)], [fill(142.01)]]) assert.equal(calculate(trades).status, 'TRADE_FILL_CONFLICT');
});

test('refuses missing data, missing fills and invalid exit prices', () => {
  assert.equal(calculatePilotFillLevels({ s: 'error' }, entry, config).status, 'TRADE_BOOK_UNAVAILABLE');
  assert.equal(calculate([]).status, 'FILL_QUANTITY_MISMATCH');
  assert.equal(calculate([], { ...entry, filledQty: 0 }).status, 'ENTRY_FILL_UNCONFIRMED');
  assert.equal(calculate([fill(1.95)]).status, 'INVALID_EXIT_LEVELS');
});
