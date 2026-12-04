'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { observePilotExits } = require('../scripts/live-fyers-pilot-linked-exits.cjs');

const contract = { symbol: 'NSE:NIFTY26D0825750PE', productType: 'INTRADAY' };
const entry = { ...contract, id: '10000001', side: 1, type: 1, status: 2, limitPrice: 145,
  tradedPrice: 142, qty: 65, filledQty: 65, remainingQuantity: 0, offlineOrder: false };
const sale = { ...contract, parentId: entry.id, status: 6, side: -1, qty: 65, filledQty: 0,
  remainingQuantity: 65, offlineOrder: false, orderValidity: 'DAY' };
const stop = { ...sale, id: '10000002', stopPrice: 140, limitPrice: 139.95, type: 4 };
const target = { ...sale, id: '10000003', stopPrice: 0, limitPrice: 152, type: 1 };
const fill = { ...contract, orderNumber: entry.id, tradeNumber: '201', tradePrice: 142, tradedQty: 65, side: 1 };
const position = { ...contract, netQty: 65 };
const instrument = { symbol: contract.symbol, lotSize: 65, tickSizePaise: 5 };
const observe = overrides => observePilotExits({ orders: [entry, stop, target], positions: [position],
  tradeBook: [fill], entryId: entry.id, instrument, ...overrides });

test('only matching linked exits at the actual fill price pass', () => {
  assert.deepEqual(observe(), { status: 'MATCHING_LINKED_EXITS_OBSERVED', quantity: 65,
    averageFillPaise: 14200, stopTriggerPaise: 14000, targetPaise: 15200 });
  assert.equal(observe({ orders: [entry, { ...stop, stopPrice: 143, limitPrice: 142.95 },
    { ...target, limitPrice: 155 }] }).status, 'LINKED_EXIT_LEVELS_NOT_MATCHED');
  assert.equal(observe({ orders: [{ ...entry, takeProfit: 152, stopLoss: 140 }] }).status, 'LINKED_EXITS_NOT_OBSERVED');
  assert.equal(observe({ orders: [entry, stop, { ...target, parentId: '10000120' }] }).status, 'OTHER_WORKING_ORDER');
  assert.equal(observe({ orders: [entry, stop, { ...target, id: stop.id }] }).status, 'LINKED_EXITS_NOT_PENDING_FOR_FULL_QUANTITY');
});

test('a partial fill must agree across books and the position, with no remaining entry working', () => {
  const partial = { ...entry, status: 1, filledQty: 20, remainingQuantity: 45 };
  const smallStop = { ...stop, qty: 20, remainingQuantity: 20 };
  const smallTarget = { ...target, qty: 20, remainingQuantity: 20 };
  const snapshot = { positions: [{ ...position, netQty: 20 }], tradeBook: [{ ...fill, tradedQty: 20 }] };
  assert.equal(observe({ ...snapshot, orders: [partial, smallStop, smallTarget] }).status, 'MATCHING_LINKED_EXITS_OBSERVED');
  assert.equal(observe({ ...snapshot, orders: [{ ...partial, status: 6 }, smallStop, smallTarget] }).status, 'ENTRY_NOT_TERMINAL');
  assert.equal(observe({ ...snapshot, orders: [partial, stop, smallTarget] }).status, 'LINKED_EXITS_NOT_PENDING_FOR_FULL_QUANTITY');
  assert.equal(observe({ orders: [entry, { ...stop, status: 4 }, target] }).status, 'LINKED_EXITS_NOT_PENDING_FOR_FULL_QUANTITY');
  assert.equal(observe({ orders: [{ ...entry, tradedPrice: 141.95 }, stop, target] }).status, 'ORDER_TRADE_BOOK_PRICE_MISMATCH');
  assert.equal(observe({ positions: [{ ...position, netQty: 20 }] }).status, 'POSITION_QUANTITY_NOT_MATCHED');
});
