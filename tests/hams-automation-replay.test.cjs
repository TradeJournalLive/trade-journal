'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { replayHams } = require('../scripts/hams-automation-replay.cjs');

const testClock = base => n => new Date(Date.parse(base) + n * 1000).toISOString();
const at = testClock('2026-12-04T04:00:00Z');
const contract = side => 'NSE:NIFTY26DEC22500' + side;
const makeQuote = (side, time, bid, ask, size) => ({ id: contract(side), side, expiry: '2026-12-29',
  strike: 22500, lotSize: 65, at: time, bid, ask, bidSize: size, askSize: size });
const tick = (n, spot = 22500, bid = 99, ask = 100, size = 500, clock = at) => ({ kind: 'tick', at: clock(n), spot,
  chain: ['CE', 'PE'].map(side => makeQuote(side, clock(n), bid, ask, size)) });
const signal = (n = 1, action = 'BUY', id = 'hams-example', closed = 0, clock = at) => ({ kind: 'signal', at: clock(n),
  payload: { strategyId: 'nifty_hams_final_3m_v1', symbol: 'NSE:NIFTY', timeframe: '3', action,
    signalId: id, automation: { mode: 'PAPER', enabled: false },
    metadata: { hamsFinalPaper: { kind: 'SIGNAL', barOpen: clock(closed - 180), high: '22510', low: '22490' } } } });
const run = (events, clock = at) => replayHams({ startedAt: clock(-60), events });

test('an alert waits for the paper breakout, then records the limit proposal and simulated fill separately', () => {
  const waiting = run([tick(0), signal(), tick(2)]);
  assert.equal(waiting.proposals.length, 0);
  assert.equal(waiting.decisions[0].status, 'WAITING_FOR_INDEX_BREAK');
  const result = run([tick(0), signal(), tick(2, 22511), tick(3, 22512, 79, 80)]);
  assert.equal(result.mode, 'HAMS_OFFLINE_REPLAY');
  assert.equal(result.realOrdersEnabled, false);
  assert.equal(result.brokerRequests, 0);
  assert.equal(result.simulatedFillsOnly, true);
  assert.deepEqual(result.proposals.map(p => [p.kind, p.side, p.contract, p.limit, p.quantity, p.dispatched]), [
    ['ENTRY', 'BUY', contract('CE'), 104, 65, false], ['EXIT', 'SELL', contract('CE'), 75, 65, false]
  ]);
  const trade = result.simulatedClosedTrades[0];
  assert.deepEqual([trade.entry, trade.stop, trade.target, trade.exit, trade.reason], [100, 80, 200, 79, 'PREMIUM_SL']);
  assert.ok(trade.netAfterEstimatedCharges < -1300);
  assert.equal(result.simulatedNextLots, 2);
});

test('a SELL signal proposes buying a put; another ID for the same bar cannot duplicate it', () => {
  const result = run([tick(0), signal(1, 'SELL', 'original'), signal(1.2, 'SELL', 'retry'), tick(2, 22489)]);
  assert.equal(result.duplicates, 1);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].side, 'BUY');
  assert.equal(result.proposals[0].contract, contract('PE'));
});

test('an order proposal is not a fill when the paper depth is too thin', () => {
  const result = run([tick(0), signal(), tick(2, 22511, 99, 100, 15), tick(4, 22512, 99, 100, 15)]);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].quantity, 65);
  assert.equal(result.simulatedPosition, null);
  assert.equal(result.decisions[0].status, 'ENTRY_LIMIT_UNFILLED');
});

test('the replay records a target and a time exit only when the shared paper rules reach them', () => {
  const target = run([tick(0), signal(), tick(2, 22511), tick(3, 22512, 200, 201)]);
  assert.equal(target.proposals.at(-1).reason, 'PREMIUM_TARGET');
  assert.equal(target.simulatedClosedTrades[0].exit, 200);
  const end = testClock('2026-12-04T09:19:57Z');
  const time = run([tick(0, 22500, 99, 100, 500, end), signal(1, 'BUY', 'close', 0, end),
    tick(2, 22511, 99, 100, 500, end), tick(3, 22511, 99, 100, 500, end)], end);
  assert.equal(time.proposals.at(-1).reason, 'TIME_EXIT');
  assert.equal(time.simulatedPosition, null);
});

test('missing history and gaps never create a simulated exit or a fresh order', () => {
  const missing = run([signal(), tick(2, 22511)]);
  assert.equal(missing.decisions[0].status, 'UNVERIFIABLE_BREAKOUT_HISTORY');
  assert.equal(missing.proposals.length, 0);
  const gap = run([tick(0), signal(), tick(2, 22511), tick(8, 22512, 79, 80)]);
  assert.equal(gap.interruption.code, 'REPLAY_MARKET_GAP');
  assert.equal(gap.interruption.positionUnverified, true);
  assert.equal(gap.proposals.length, 1);
  assert.equal(gap.simulatedClosedTrades.length, 0);
});

test('wrong-strategy and real-order payloads are not accepted in the replay', () => {
  const wrong = signal();
  wrong.payload.strategyId = 'rsi';
  assert.throws(() => run([tick(0), wrong]), /INVALID_HAMS_REPLAY_SIGNAL/);
  const live = signal();
  live.payload.automation = { mode: 'LIVE', enabled: true };
  assert.throws(() => run([tick(0), live]), /INVALID_HAMS_REPLAY_SIGNAL/);
  assert.throws(() => run([tick(2), tick(1)]), /EVENTS_OUT_OF_ORDER/);
});
