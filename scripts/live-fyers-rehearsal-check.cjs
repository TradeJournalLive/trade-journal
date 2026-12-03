'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { createFyersOrderRehearsal } = require('./live-fyers-order-rehearsal.cjs');
const { verifyPilotProtection } = require('./live-fyers-pilot-check.cjs');

async function runOrderRehearsal(privateDir) {
  const checks = [];
  let step = 'SQLITE_SUPPORT_REQUIRED';
  let dir;
  let journal;
  try {
    const { openOrderJournal } = require('./live-order-journal.cjs');
    step = 'PRIVATE_JOURNAL';
    dir = mkdtempSync(join(privateDir, '.order-rehearsal-'));
    const file = join(dir, 'synthetic.sqlite');
    journal = openOrderJournal(file);
    const now = 20000;
    const symbol = 'NSE:NIFTY26NOV25250CE';
    const instrument = { symbol, lotSize: 65, tickSizePaise: 5 };
    const entry = { id: 'synthetic-hams-entry', mode: 'REHEARSAL', contract: symbol,
      side: 'BUY', fyersType: 1, quantity: 130, limitPricePaise: 12500 };
    const prices = { triggerPricePaise: 10500, limitPricePaise: 10450 };
    const snapshot = { ordersAt: now, positionsAt: now, workingOrder: false, reconciled: true,
      unresolvedOrder: false, brokerQuantity: 0, trackedQuantity: 0, confirmedStopQuantity: 0 };
    const payloads = [];
    const create = () => createFyersOrderRehearsal({ journal, clock: () => now,
      simulateSubmit: async payload => {
        payloads.push(payload);
        if (payload.type === 4) throw Error('synthetic lost acknowledgement');
        return { s: 'ok', code: 1101, id: '100001' };
      } });
    const row = (payload, id, status, filledQty, remainingQuantity) => ({
      ...payload, id, status, filledQty, remainingQuantity, orderTag: '1:' + payload.orderTag,
      orderValidity: payload.validity
    });
    const book = order => ({ s: 'ok', code: 200, orderBook: [order] });
    const pos = netQty => [{ symbol, productType: 'INTRADAY', netQty }];
    let runner = create();

    step = 'STALE_ACCOUNT_BLOCKED';
    await assert.rejects(runner.entry(entry, instrument, { ...snapshot, ordersAt: now - 6000 }), /STALE/);
    assert.equal(payloads.length, 0);
    checks.push(step);

    step = 'ACKNOWLEDGEMENT_IS_NOT_A_FILL';
    const ack = await runner.entry(entry, instrument, snapshot);
    assert.equal(ack.orderSubmission, false);
    assert.equal(ack.order.status, 'RECONCILE_REQUIRED');
    assert.equal(ack.order.filled, 0);
    await assert.rejects(runner.protect(entry.id, prices, instrument), /FILL_REQUIRED/);
    checks.push(step);

    step = 'PARTIAL_FILL_SIZES_STOP';
    const partial = row(payloads[0], '100001', 6, 65, 65);
    assert.equal(runner.reconcile(entry.id, book(partial), 1).order.filled, 65);
    const submitted = await runner.protect(entry.id, prices, instrument);
    assert.equal(payloads[1].qty, 65);
    assert.equal(submitted.order.status, 'RECONCILE_REQUIRED');
    checks.push(step);

    step = 'LOST_ACK_NOT_RETRIED_AFTER_RESTART';
    journal.close();
    journal = null;
    journal = openOrderJournal(file);
    runner = create();
    await assert.rejects(runner.protect(entry.id, prices, instrument), /DUPLICATE_ORDER_INTENT/);
    await assert.rejects(runner.entry(entry, instrument, snapshot), /DUPLICATE_ORDER_INTENT/);
    const stop = row(payloads[1], '100002', 6, 0, 65);
    assert.equal(runner.reconcile('stop:' + entry.id, book(stop), 1).order.status, 'WORKING');
    assert.equal(payloads.length, 2);
    checks.push(step);

    step = 'WORKING_REMAINDER_AND_LATE_FILL_BLOCK_PROTECTION';
    assert.equal(verifyPilotProtection([partial, stop], pos(65), partial.id, stop.id), 'ENTRY_NOT_CONFIRMED_TERMINAL');
    const full = row(payloads[0], '100001', 2, 130, 0);
    assert.equal(verifyPilotProtection([full, stop], pos(130), full.id, stop.id), 'STOP_NOT_MATCHED');
    checks.push(step);

    step = 'TERMINAL_PARTIAL_FILL_AND_EXACT_STOP_MATCH';
    const cancelled = row(payloads[0], '100001', 1, 65, 0);
    assert.equal(runner.reconcile(entry.id, book(cancelled), 2).order.status, 'CANCELLED');
    assert.equal(verifyPilotProtection([cancelled, stop], pos(65), cancelled.id, stop.id), 'MATCHING_STOP_OBSERVED');
    checks.push(step);
    return { status: 'PASSED', checks };
  } catch {
    return { status: 'FAILED', checks, failedStep: step };
  } finally {
    try { journal?.close(); }
    finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
  }
}

module.exports = { runOrderRehearsal };
