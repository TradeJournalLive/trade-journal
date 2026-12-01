'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const ts = require('typescript');
const { recoverForFreshSignal } = require('../scripts/hams-independent-recovery.cjs');

function load(name) {
  const file = path.resolve(__dirname, '../app/lib/algo/', name + '.ts');
  const copy = new Module(file, module);
  copy.require = id => id.startsWith('./') ? load(id.slice(2)) : require(id);
  copy._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, file);
  return copy.exports;
}

const { newLimitState, observeLimitIndex } = load('niftyLimitPaper');
const { receiveHamsLimit } = load('hamsLimitAdapter');
const worker = fs.readFileSync(path.resolve(__dirname, '../scripts/hams-final-worker.cjs'), 'utf8');
const onMessageSource = worker.slice(worker.indexOf('function onMessage('), worker.indexOf('function initializeLossCycle('));
const base = Date.parse('2026-12-01T08:39:00Z');
const at = seconds => new Date(base + seconds * 1000).toISOString();
const instrument = 'NSE:NIFTY50-INDEX';

function fixture() {
  const rules = newLimitState(at(-1200), 3, false, true);
  rules.ticks = [{ at: at(-480), price: 25900 }];
  rules.position = { signalId: 'interrupted-sell', contract: { id: 'paper-pe' } };
  const state = { enabled: true, position: rules.position, balance: rules.balance,
    nextLots: rules.nextLots, trades: [], rulesV2: rules };
  const incidents = [{ signalId: 'interrupted-sell', at: at(-465), position: structuredClone(rules.position) }];
  const decisions = [{ id: 'interrupted-sell', status: 'ENTERED' }];
  let now = base;
  let normalExecutionCalls = 0;
  const send = vm.runInNewContext(onMessageSource + '\nonMessage', {
    state, spot: null, activeLtp: null, feedAt: null, stopped: false,
    INDEX: instrument, INDIA_VIX: 'VIX', quotes: new Map(), depths: new Map(),
    Date: class extends Date { static now() { return now; } }, now: () => new Date(now).toISOString(),
    readDepth: () => null, observeLimitIndex, executionAllowed: () => false,
    guardOwnershipPause() {}, tryEntry() { normalExecutionCalls++; }, stopWorker(operation, error) { throw error; }
  });
  const newSignal = { id: 'fresh-buy', action: 'BUY', closedAt: at(2), receivedAt: at(4),
    high: 25910, low: 25890, interval: 3 };
  return {
    state, executionCalls: () => normalExecutionCalls,
    send(packet, receivedAt) { now = base + receivedAt * 1000; send(packet); },
    tick(price, exchangeAt, receivedAt = exchangeAt) {
      now = base + receivedAt * 1000;
      send({ symbol: instrument, exch_feed_time: (base + exchangeAt * 1000) / 1000, ltp: price });
    },
    recover() {
      const snapshot = recoverForFreshSignal({ state, incidents, decisions }, newSignal, at(4.1));
      return { snapshot, next: receiveHamsLimit(snapshot.state, newSignal, at(4.1)) };
    }
  };
}

test('paused HAMS records real observations without trading and evaluates the first fresh signal after review', () => {
  const f = fixture();
  f.tick(25900, 1);
  f.tick(25902, 3);
  assert.equal(f.executionCalls(), 0);
  assert.equal(f.state.position.signalId, 'interrupted-sell');
  assert.deepEqual(f.state.trades, []);
  assert.equal(f.state.rulesV2.ticks.at(-1).at, at(3));

  const { snapshot, next } = f.recover();
  assert.equal(snapshot.decisions[0].status, 'EXCLUDED_UNVERIFIED');
  assert.equal(next.balance, f.state.balance);
  assert.deepEqual(next.trades, []);
  assert.equal(next.position, null);
  assert.equal(next.status, 'WAITING_FOR_INDEX_BREAK');
});

test('stale, future and non-index packets cannot fill a genuine gap', () => {
  const f = fixture();
  f.tick(25900, -6, 1);
  f.tick(25900, 5, 3);
  f.send({ symbol: 'different-symbol', exch_feed_time: (base + 3000) / 1000, bid_price: 10, ask_price: 12 }, 3);
  assert.equal(f.state.rulesV2.ticks.at(-1).at, at(-480));
  assert.equal(f.recover().next.status, 'UNVERIFIABLE_BREAKOUT_HISTORY');
  assert.equal(f.executionCalls(), 0);
});

test('a fresh crossed tick with no pre-signal baseline cannot verify a breakout', () => {
  const f = fixture();
  f.tick(25911, 3);
  assert.equal(f.recover().next.status, 'UNVERIFIABLE_BREAKOUT_HISTORY');
});
