'use strict';

const { readFileSync, statSync } = require('node:fs');
const { resolve } = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const allowed = new Set(['hamsFinalPaper', 'hamsLimitAdapter', 'niftyLimitPaper', 'niftySignal', 'niftyLossCycle', 'maxPaperCapital']);
const cache = new Map();
function loadRule(name) {
  if (!allowed.has(name)) throw Error('UNEXPECTED_HAMS_RULE_IMPORT');
  if (cache.has(name)) return cache.get(name);
  const file = resolve(__dirname, '../app/lib/algo', name + '.ts');
  const compiled = new Module(file, module);
  compiled.require = specifier => {
    if (!specifier.startsWith('./')) throw Error('UNEXPECTED_HAMS_RULE_IMPORT');
    return loadRule(specifier.slice(2));
  };
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  compiled._compile(outputText, file);
  cache.set(name, compiled.exports);
  return compiled.exports;
}

const { emptyHamsState } = loadRule('hamsFinalPaper');
const { initializeHamsLimits, receiveHamsLimit, markHamsLimit } = loadRule('hamsLimitAdapter');
const { niftySignalCandle } = loadRule('niftySignal');
const { startNiftyLossCycle, niftyFreshSessionAt } = loadRule('niftyLossCycle');
const strategyId = 'nifty_hams_final_3m_v1';
const maxGapMs = 5000;
const price = n => Number.isFinite(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
function millis(value) {
  const n = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(n)) throw Error('INVALID_REPLAY_TIMESTAMP');
  return n;
}

function replaySignal(payload, receivedAt, eventTime) {
  if (payload?.strategyId !== strategyId || payload.symbol !== 'NSE:NIFTY' || !['BUY', 'SELL'].includes(payload.action) ||
      String(payload.timeframe) !== '3' || payload.automation?.enabled !== false || payload.automation.mode !== 'PAPER' ||
      payload.metadata?.diagnostic || typeof payload.signalId !== 'string' || !payload.signalId.trim() ||
      payload.signalId.length > 200 || payload.signalId.startsWith('panel-test-')) throw Error('INVALID_HAMS_REPLAY_SIGNAL');
  const candle = niftySignalCandle(payload.metadata?.hamsFinalPaper, payload.timeframe);
  if (!candle || millis(candle.closedAt) > millis(receivedAt) || millis(receivedAt) > eventTime) throw Error('INVALID_HAMS_REPLAY_SIGNAL');
  return { id: `${strategyId}:${new Date(candle.closedAt).toISOString()}:${payload.action}`, action: payload.action,
    interval: 3, receivedAt, closedAt: candle.closedAt, high: candle.high, low: candle.low };
}

function replayQuote(q, now) {
  if (typeof q?.id !== 'string' || !/^NSE:NIFTY[0-9][A-Z0-9]{1,29}(CE|PE)$/.test(q.id) ||
      typeof q.expiry !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(q.expiry) || q.side !== q.id.slice(-2) ||
      !price(q.strike) || !count(q.lotSize) || !q.lotSize || !price(q.bid) || !price(q.ask) || q.ask < q.bid ||
      !count(q.bidSize) || !count(q.askSize) || millis(q.at) > now) throw Error('INVALID_HAMS_REPLAY_QUOTE');
  const { id, expiry, strike, side, lotSize, at, bid, ask, bidSize, askSize } = q;
  const levels = key => {
    if (q[key] === undefined) return undefined;
    if (!Array.isArray(q[key]) || q[key].length > 20 || q[key].some(l => !price(l?.price) || !count(l.quantity) || !l.quantity)) {
      throw Error('INVALID_HAMS_REPLAY_DEPTH');
    }
    return q[key].map(l => ({ price: l.price, quantity: l.quantity }));
  };
  if (q.depthAt !== undefined && millis(q.depthAt) > now) throw Error('INVALID_HAMS_REPLAY_DEPTH');
  return { id, expiry, strike, side, lotSize, at, bid, ask, bidSize, askSize,
    depthAt: q.depthAt, bids: levels('bids'), asks: levels('asks') };
}

function replayHams({ startedAt, events } = {}) {
  let cursor = millis(startedAt);
  if (!Array.isArray(events) || events.length > 5000) throw Error('INVALID_HAMS_REPLAY_EVENTS');
  let state = initializeHamsLimits({ ...emptyHamsState(), enabled: true }, startedAt);
  state.rulesV2.lossCycleFrom = niftyFreshSessionAt;
  startNiftyLossCycle(state.rulesV2, startedAt);
  let lastTick;
  let lastActiveQuoteAt;
  let duplicates = 0;
  let interruption = null;
  const proposals = [];
  const proposalKeys = new Set();
  const observe = order => {
    const key = JSON.stringify([order.kind, order.signalId, order.contract, order.orderType, order.quantity, order.limit, order.reason]);
    if (!proposalKeys.has(key)) { proposalKeys.add(key); proposals.push({ ...order, dispatched: false }); }
  };
  for (const event of events) {
    const now = millis(event?.at);
    if (now < cursor) throw Error('HAMS_REPLAY_EVENTS_OUT_OF_ORDER');
    cursor = now;
    if (state.rulesV2.setup || state.position) {
      if ((lastTick && now - millis(lastTick.at) > maxGapMs) ||
          (state.position && lastActiveQuoteAt && now - millis(lastActiveQuoteAt) > maxGapMs)) {
        interruption = { at: event.at, code: 'REPLAY_MARKET_GAP', positionUnverified: Boolean(state.position) };
        break;
      }
    }
    if (event.kind === 'signal') {
      const signal = replaySignal(event.payload, event.receivedAt ?? event.at, now);
      if (state.rulesV2.seen.includes(signal.id)) { duplicates++; continue; }
      state = receiveHamsLimit(state, signal, event.at);
      if (state.rulesV2.setup?.triggered && lastTick && now - millis(lastTick.at) <= maxGapMs) {
        state = markHamsLimit(state, { ...lastTick, at: event.at }, true, observe);
      }
    } else if (event.kind === 'tick') {
      if ((lastTick && millis(lastTick.at) >= now) || !price(event.spot) || !Array.isArray(event.chain) || event.chain.length > 160) {
        throw Error('INVALID_HAMS_REPLAY_TICK');
      }
      const chain = event.chain.map(q => replayQuote(q, now));
      if (new Set(chain.map(q => q.id)).size !== chain.length) throw Error('DUPLICATE_HAMS_REPLAY_QUOTE');
      lastTick = { at: event.at, spot: event.spot, chain };
      state = markHamsLimit(state, lastTick, true, observe);
    } else throw Error('UNKNOWN_HAMS_REPLAY_EVENT');
    const positionQuote = state.position && lastTick?.chain.find(q => q.id === state.position.contract.id && now - millis(q.at) <= maxGapMs);
    if (!state.position) lastActiveQuoteAt = undefined;
    else if (positionQuote) lastActiveQuoteAt = positionQuote.at;
  }
  const tradeSummary = t => ({ signalId: t.signalId, contract: t.contract.id, quantity: t.quantity, lots: t.lots,
    entry: t.entry, stop: t.stop, target: t.target, openedAt: t.openedAt,
    ...(t.closedAt ? { exit: t.exit, closedAt: t.closedAt, reason: t.reason, netAfterEstimatedCharges: t.pnl } : {}) });
  return { mode: 'HAMS_OFFLINE_REPLAY', realOrdersEnabled: false, brokerRequests: 0, simulatedFillsOnly: true,
    duplicates, interruption, proposals, decisions: state.rulesV2.decisions,
    simulatedPosition: state.position ? tradeSummary(state.position) : null,
    simulatedClosedTrades: state.trades.map(tradeSummary), simulatedNextLots: state.nextLots };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw Error('USAGE: node scripts/hams-automation-replay.cjs fixture.json');
    const file = process.argv[2];
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('INVALID_HAMS_REPLAY_FILE');
    process.stdout.write(JSON.stringify(replayHams(JSON.parse(readFileSync(file, 'utf8'))), null, 2) + '\n');
  } catch (error) {
    const message = typeof error?.message === 'string' && /^[A-Z_]+(?:[: ].*)?$/.test(error.message) ? error.message : 'HAMS_REPLAY_FAILED';
    console.error(message);
    process.exitCode = 1;
  }
}

module.exports = { replayHams };
