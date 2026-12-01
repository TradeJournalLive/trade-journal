'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyPilotProtection } = require('../scripts/live-fyers-pilot-check.cjs');
const contract = { symbol: 'NSE:NIFTY26DEC25250CE', productType: 'INTRADAY' };
const entry = { ...contract, id: '123456', status: 2, side: 1, type: 1, qty: 65, filledQty: 65, remainingQuantity: 0 };
const stop = { ...contract, id: '654321', status: 6, side: -1, type: 4, qty: 65, filledQty: 0, remainingQuantity: 65, orderValidity: 'DAY', offlineOrder: false, stopPrice: 150, limitPrice: 149 };
const position = { ...contract, netQty: 65 };
const check = (orders, positions) => verifyPilotProtection(orders, positions, entry.id, stop.id);
for (const [name, orders, positions, verdict] of [
  ['full fill', [entry, stop], [position], 'MATCHING_STOP_OBSERVED'],
  ['terminal partial fill', [{ ...entry, status: 1, filledQty: 20 }, { ...stop, qty: 20, remainingQuantity: 20 }], [{ ...position, netQty: 20 }], 'MATCHING_STOP_OBSERVED'],
  ['working partial fill', [{ ...entry, status: 6, filledQty: 20 }, stop], [position], 'ENTRY_NOT_CONFIRMED_TERMINAL'],
  ['wrong stop size', [entry, { ...stop, qty: 20 }], [position], 'STOP_NOT_MATCHED'],
  ['rejected stop', [entry, { ...stop, status: 5 }], [position], 'STOP_NOT_MATCHED'],
  ['stop for wrong symbol', [entry, { ...stop, symbol: 'NSE:NIFTY26DEC25250PE' }], [position], 'STOP_NOT_MATCHED'],
  ['unrelated working order on same contract', [entry, stop, { ...stop, id: '333333' }], [position], 'OTHER_WORKING_ORDER'],
  ['missing stop', [entry], [position], 'ORDER_MISSING_OR_AMBIGUOUS'],
  ['duplicate ID', [entry, stop, stop], [position], 'ORDER_MISSING_OR_AMBIGUOUS'],
  ['wrong net quantity', [entry, stop], [{ ...position, netQty: 130 }], 'POSITION_NOT_MATCHED'],
  ['flat position', [entry, stop], [], 'POSITION_NOT_MATCHED']
]) test(name, () => assert.equal(check(orders, positions), verdict));
