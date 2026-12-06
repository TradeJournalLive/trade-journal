'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { quoteReader, startIndependentFeed } = require('../scripts/independent-paper-feed.cjs');
const { createIndependentPaperEngine } = require('../scripts/independent-paper-engine.cjs');

const index = 'NSE:NIFTY50-INDEX';
const vix = 'NSE:INDIAVIX-INDEX';
const now = Date.parse('2026-12-04T04:00:00Z');
const tick = (symbol, at, ltp) => ({ type: 'if', symbol, exch_feed_time: at / 1000, ltp });

test('VIX is cached, validated and attached to index updates without acting as a trading tick', () => {
  const ticks = [];
  let clock = now;
  const reader = quoteReader({ contracts: () => [], onTick: t => ticks.push(t), clock: () => clock, includeIndiaVix: true });
  reader.receive(tick(vix, now, 17.5));
  reader.receive(tick(vix, now - 1000, 15.5));
  reader.receive(tick(vix, now + 1000, 14.5));
  assert.equal(ticks.length, 0);
  reader.receive(tick(index, now, 25000));
  assert.deepEqual(ticks[0].indiaVix, { value: 17.5, at: new Date(now).toISOString() });
  clock += 61000;
  reader.receive(tick(index, clock, 25001));
  assert.equal(ticks[1].indiaVix, undefined);
  reader.receive(tick(vix, clock, 14.4));
  reader.clear();
  reader.receive(tick(index, clock, 25002));
  assert.equal(ticks[2].indiaVix, undefined);
});

test('only the enabled profile requests VIX and a VIX subscription failure does not prevent index updates', async () => {
  const contract = 'NSE:NIFTY26D0825750CE';
  const csv = Array(17).fill('');
  for (const [i, val] of [[3, 65], [8, Date.parse('2026-12-08T10:00:00Z') / 1000],
    [9, contract], [13, 'NIFTY'], [15, 25750], [16, 'CE']]) csv[i] = val;
  for (const enabled of [false, true]) {
    const socket = new EventEmitter(), subscriptions = [], ticks = [], failures = [];
    socket.connect = () => socket.emit('connect');
    socket.subscribe = (symbols, depth) => {
      subscriptions.push([symbols, depth]);
      if (symbols.includes(vix)) throw Error('fixture subscription rejected');
    };
    const stop = await startIndependentFeed({ appId: 'fixture', accessToken: 'fixture', directory: '/fixture',
      onTick: t => ticks.push(t), onError: e => failures.push(e.code), clock: () => now, includeIndiaVix: enabled,
      socketFactory: () => socket, request: async url => url.endsWith('.csv') ? new Response(csv.join(',')) :
        Response.json({ s: 'ok', data: { optionsChain: [{ option_type: 'CE', symbol: contract }] } }) });
    try {
      assert.deepEqual(subscriptions[0], [[index, contract], undefined]);
      assert.deepEqual(subscriptions[1], [[contract], true]);
      if (enabled) assert.deepEqual(subscriptions[2], [[vix], undefined]);
      else assert.equal(subscriptions.length, 2);
      socket.emit('message', tick(index, now, 25750));
      assert.equal(ticks.length, 1);
      assert.equal(ticks[0].indiaVix, undefined);
      assert.deepEqual(failures, enabled ? ['FYERS_INDIA_VIX_SUBSCRIBE_FAILED'] : []);
    } finally { stop(); }
  }
});

test('RSI consumes streamed VIX at the paper fill and keeps that target in its SQLite trade', t => {
  let clock = now;
  const directory = mkdtempSync(join(tmpdir(), 'rsi-vix-paper-'));
  const strategyId = 'nifty_rsi_kernal_1m_v1';
  const option = { id: 'NSE:NIFTY26D0825750CE', expiry: '2026-12-08', strike: 25750, side: 'CE', lotSize: 65 };
  const engine = createIndependentPaperEngine({ file: join(directory, 'rsi-kernal.sqlite'), owner: 'fixture',
    rsiOnly: true, currentStrategyId: strategyId, clock: () => clock });
  t.after(() => { engine.close(); rmSync(directory, { recursive: true, force: true }); });
  const reader = quoteReader({ contracts: () => [option], clock: () => clock, includeIndiaVix: true,
    onTick: observation => engine.tick(observation) });
  const mark = (spot, bid, ask) => reader.receive([
    { ...tick(option.id, clock, bid), type: 'sf', bid_price: bid, ask_price: ask, bid_size: 500, ask_size: 500 },
    tick(index, clock, spot)
  ]);
  engine.control('current', { enabled: true, id: 'enable-fixture' });
  mark(25750, 139, 140);
  clock += 1000;
  engine.signal('current', { strategyId, signalId: 'fixture-rsi-buy', symbol: 'NSE:NIFTY', action: 'BUY', timeframe: '1',
    automation: { enabled: false, mode: 'PAPER' }, metadata: { niftyPaper: { kind: 'SIGNAL',
      closedAt: new Date(now).toISOString(), high: 25760, low: 25740 } } });
  engine.process('current');
  clock += 1000;
  reader.receive(tick(vix, clock, 14.5));
  mark(25761, 139, 140);
  const opened = engine.read('current').state.rules.position;
  assert.equal(opened.target, 200);
  assert.equal(opened.stop, 120);
  assert.equal(opened.indiaVix.value, 14.5);
  clock += 1000;
  reader.receive(tick(vix, clock, 17.5));
  mark(25761, 200, 201);
  const rules = engine.read('current').state.rules;
  assert.equal(rules.position, null);
  assert.equal(rules.trades[0].reason, 'PREMIUM_TARGET');
  assert.equal(rules.trades[0].target, 200);
  assert.equal(rules.trades[0].indiaVix.value, 14.5);
});
