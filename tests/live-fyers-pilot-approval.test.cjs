'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createService } = require('../scripts/live-fyers-service.cjs');
const { openOrderJournal } = require('../scripts/live-order-journal.cjs');

const origin = 'https://example.test';
const password = 'synthetic-operator-password';
const authorization = 'Basic ' + Buffer.from('operator:' + password).toString('base64');
const contract = 'NSE:NIFTY26DEC25000CE';
const ticket = { id: 'test-ticket', contract, limitPaise: 12500, stopOffsetPaise: 2000,
  targetOffsetPaise: 10000, maxPremiumPaise: 812500, protectionBasis: 'LIMIT_OFFSETS' };
const raw = { ticket, startsAt: '2026-12-04T04:30:00Z', endsAt: '2026-12-04T04:40:00Z' };
const start = Date.parse(raw.startsAt) + 1000;
const preview = '/live/pilot/preview';
const submit = '/live/pilot/submit';
const status = '/live/pilot/status';
const exits = '/live/fyers/pilot-exits';
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const confirm = (nonce, confirmation = 'SUBMIT ONE LIVE ORDER') => new URLSearchParams({ nonce, confirmation }).toString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fyers-pilot-approval-'));
  const broker = { now: start, requests: [], marketOpen: true, positions: [], orders: [], trades: [],
    token: 'test-token', failAck: false, lotSize: 65 };
  const env = { LIVE_FYERS_DATA_DIR: dir, LIVE_OPERATOR_PASSWORD: password,
    LIVE_TOKEN_KEY: '1'.repeat(64), LIVE_FYERS_APP_ID: 'EXAMPLE-200', LIVE_FYERS_SECRET: 'synthetic-secret',
    LIVE_FYERS_REDIRECT_URL: origin + '/live/fyers/callback', LIVE_FYERS_ONE_ORDER_PILOT: '1',
    LIVE_FYERS_PILOT_TICKET: JSON.stringify(raw) };
  const closed = [];
  t.after(() => { for (const close of closed.reverse()) close(); rmSync(dir, { recursive: true, force: true }); });

  async function boot(overrides = {}) {
    const server = await createService({ ...env, ...overrides }, { clock: () => broker.now,
      fetcher: async (url, options) => {
        const path = new URL(url).pathname;
        broker.requests.push([options.method, path]);
        switch (path) {
          case '/api/v3/validate-authcode': return Response.json({ s: 'ok', access_token: broker.token });
          case '/data/marketStatus': return Response.json({ s: 'ok', code: 200, marketStatus: [
            { exchange: 10, segment: 11, market_type: 'NORMAL', status: broker.marketOpen ? 'OPEN' : 'CLOSED' }
          ] });
          case '/api/v3/orders':
            if (broker.ordersTimeout) throw new DOMException('synthetic timeout', 'TimeoutError');
            if (broker.ordersError) return Response.json(broker.ordersError.body, { status: broker.ordersError.status });
            return Response.json({ s: 'ok', code: 200, orderBook: broker.orders });
          case '/api/v3/positions': return Response.json({ s: 'ok', code: 200, netPositions: broker.positions });
          case '/api/v3/tradebook':
            if (broker.tradeBookError) return Response.json({ s: 'error', code: -16, message: 'private broker detail' }, { status: 401 });
            return Response.json({ s: 'ok', code: 200, tradeBook: broker.trades });
          case '/sym_details/NSE_FO_sym_master.json':
            assert.equal(options.headers.Authorization, undefined);
            return Response.json({ [contract]: { tradeStatus: 1, exInstType: 14, optType: 'CE',
              expiryDate: String(Date.parse('2026-12-29T10:00:00Z') / 1000), minLotSize: broker.lotSize,
              tickSize: 0.05, qtyFreeze: '1800' } });
          case '/api/v3/orders/sync':
            broker.lastPayload = JSON.parse(options.body);
            if (broker.failAck) throw Error('test dropped connection');
            return Response.json({ s: 'ok', code: 1101, id: '10001001' });
          default: throw Error('unexpected mock request: ' + path);
        }
      } });
    closed.push(() => server.emit('close'));
    const handler = server.listeners('request')[0];
    async function call(url, { method = 'GET', headers = {}, data = '' } = {}) {
      const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; },
        end(body) { this.body = body; } };
      await handler({ url, method, headers, async *[Symbol.asyncIterator]() { if (data) yield Buffer.from(data); } }, response);
      return response;
    }
    const request = (url, data = '', headers = {}) => call(url, {
      method: 'POST', data, headers: { authorization, origin, ...form, ...headers }
    });
    return { call, request, async connect() {
      const login = await request('/live/fyers/connect');
      assert.equal(login.statusCode, 303);
      const state = new URL(login.headers.Location).searchParams.get('state');
      const saved = await call('/live/fyers/callback?state=' + state + '&auth_code=synthetic', {
        headers: { authorization, cookie: login.headers['Set-Cookie'].split(';')[0] }
      });
      assert.equal(saved.statusCode, 200);
    } };
  }
  return { boot, broker, sends: () => broker.requests.filter(([method, path]) => method === 'POST' && path === '/api/v3/orders/sync').length };
}

const nonceOf = result => {
  assert.equal(result.statusCode, 200, result.body);
  return /name="nonce" value="([\da-f]{64})"/.exec(result.body)[1];
};

test('pilot is locked by default and rejects absent or invalid opt-in without touching FYERS', async t => {
  const f = fixture(t);
  const disabled = await f.boot({ LIVE_FYERS_ONE_ORDER_PILOT: '' });
  assert.match((await disabled.call('/health')).body, /Pilot approval: locked/);
  assert.equal((await disabled.request(preview)).statusCode, 403);
  assert.equal((await disabled.request(submit, confirm('fake'))).statusCode, 403);
  const invalid = await f.boot({ LIVE_FYERS_PILOT_TICKET: JSON.stringify({ ...raw, endsAt: '2026-12-04T10:00:00Z' }) });
  assert.match((await invalid.call('/health')).body, /configuration not verified/);
  assert.deepEqual(f.broker.requests, []);
});

test('a ticket requesting actual-fill protection cannot silently enable the limit-offset submitter', async t => {
  const f = fixture(t);
  for (const protectionBasis of [undefined, 'ACTUAL_FILL']) {
    const app = await f.boot({ LIVE_FYERS_PILOT_TICKET: JSON.stringify({ ...raw, ticket: { ...ticket, protectionBasis } }) });
    assert.equal((await app.request(preview)).statusCode, 403);
    assert.equal((await app.request(submit, confirm('fake'))).statusCode, 403);
  }
  assert.deepEqual(f.broker.requests, []);
});

test('the operator-only linked exits check uses broker reads only and works with live submission locked', async t => {
  const f = fixture(t);
  const app = await f.boot({ LIVE_FYERS_ONE_ORDER_PILOT: '' });
  const entryId = '10000001';
  const formData = 'entryId=' + entryId;
  assert.equal((await app.request(exits, formData, { authorization: '' })).statusCode, 401);
  assert.equal((await app.request(exits, formData, { origin: 'https://other.test' })).statusCode, 403);
  assert.equal((await app.request(exits, formData + '&entryId=10000009')).statusCode, 400);
  assert.deepEqual(f.broker.requests, []);
  await app.connect();

  const market = { symbol: contract, productType: 'INTRADAY', orderValidity: 'DAY', offlineOrder: false };
  const sale = { ...market, parentId: entryId, status: 6, side: -1, qty: 65, filledQty: 0, remainingQuantity: 65 };
  f.broker.orders = [
    { ...market, id: entryId, status: 2, side: 1, type: 1, qty: 65, filledQty: 65, remainingQuantity: 0,
      limitPrice: 145, tradedPrice: 142 },
    { ...sale, id: '10000002', type: 4, stopPrice: 140, limitPrice: 139.95 },
    { ...sale, id: '10000003', type: 1, stopPrice: 0, limitPrice: 152 }
  ];
  f.broker.positions = [{ symbol: contract, productType: 'INTRADAY', netQty: 65 }];
  f.broker.trades = [{ symbol: contract, productType: 'INTRADAY', orderNumber: entryId, tradeNumber: '301',
    tradePrice: 142, tradedQty: 65, side: 1 }];
  const start = f.broker.requests.length;
  const matched = await app.request(exits, formData);
  assert.equal(matched.statusCode, 200, matched.body);
  assert.match(matched.body, /Filled quantity: 65 at INR 142.00/);
  assert.match(matched.body, /Expected stop trigger: INR 140.00/);
  assert.match(matched.body, /Expected target: INR 152.00/);
  assert.match(matched.body, /does not prove later execution/);
  assert.deepEqual(f.broker.requests.slice(start), [
    ['GET', '/api/v3/orders'], ['GET', '/api/v3/positions'], ['GET', '/api/v3/tradebook'],
    ['GET', '/sym_details/NSE_FO_sym_master.json']
  ]);

  f.broker.orders[1].stopPrice = 143;
  const mismatched = await app.request(exits, formData);
  assert.equal(mismatched.statusCode, 409);
  assert.match(mismatched.body, /LINKED_EXIT_LEVELS_NOT_MATCHED/);
  assert.equal(f.broker.requests.filter(([, path]) => path.endsWith('sym_master.json')).length, 1);
  f.broker.tradeBookError = true;
  const expired = await app.request(exits, formData);
  assert.equal(expired.statusCode, 409);
  assert.match(expired.body, /Trade book: SESSION REJECTED/);
  assert.doesNotMatch(expired.body, /private broker detail/);
  assert.equal(f.sends(), 0);
});

test('private preview requires current FYERS status, an empty account, and verified contract', async t => {
  const f = fixture(t);
  const app = await f.boot();
  assert.equal((await app.call(preview, { method: 'POST', headers: { origin } })).statusCode, 401);
  assert.equal((await app.request(preview, '', { origin: 'https://other.test' })).statusCode, 403);
  assert.equal((await app.call(submit, { headers: { authorization } })).statusCode, 404);
  assert.equal((await app.request(submit, confirm('fake'))).statusCode, 409);
  f.broker.now = Date.parse(raw.endsAt);
  assert.match((await app.request(preview)).body, /PILOT_WINDOW_CLOSED/);
  assert.deepEqual(f.broker.requests, []);
  f.broker.now = start;
  await app.connect();
  f.broker.marketOpen = false;
  assert.match((await app.request(preview)).body, /PILOT_MARKET_NOT_OPEN/);
  f.broker.marketOpen = true;
  f.broker.positions = [{ netQty: -65 }];
  assert.match((await app.request(preview)).body, /PILOT_ACCOUNT_NOT_FLAT/);
  f.broker.positions = [];
  f.broker.lotSize = 75;
  assert.match((await app.request(preview)).body, /PILOT_PREMIUM_CAP_EXCEEDED/);
  assert.equal(f.sends(), 0);
});

test('approval expires and checks fresh broker status and account identity again', async t => {
  const f = fixture(t);
  const app = await f.boot();
  await app.connect();
  const expired = nonceOf(await app.request(preview));
  f.broker.now += 60000;
  assert.match((await app.request(submit, confirm(expired))).body, /PILOT_PREVIEW_REQUIRED/);
  const sessionChanged = nonceOf(await app.request(preview));
  f.broker.token = 'new-test-token';
  await app.connect();
  assert.match((await app.request(submit, confirm(sessionChanged))).body, /PILOT_SESSION_CHANGED/);
  const pendingOrder = nonceOf(await app.request(preview));
  f.broker.orders = [{ status: 6 }];
  assert.match((await app.request(submit, confirm(pendingOrder))).body, /PILOT_ACCOUNT_NOT_FLAT/);
  assert.equal(f.sends(), 0);
});

test('explicit confirmation permits exactly one fake submission; timeout locks all other tickets', async t => {
  const f = fixture(t);
  const app = await f.boot();
  await app.connect();
  const draft = await app.request(preview);
  const nonce = nonceOf(draft);
  assert.match(draft.body, /1 lot \(65 units\)/);
  assert.equal(f.sends(), 0);
  assert.match((await app.request(submit, confirm(nonce, 'yes'))).body, /PILOT_PREVIEW_REQUIRED/);
  assert.equal((await app.request(submit, confirm(nonce) + '&qty=130')).statusCode, 400);
  f.broker.failAck = true;
  const results = await Promise.all([app.request(submit, confirm(nonce)), app.request(submit, confirm(nonce))]);
  assert.ok(results.some(result => result.body.includes('acknowledgement unavailable')));
  assert.equal(f.sends(), 1);
  assert.equal(f.broker.lastPayload.qty, 65);
  const restarted = await f.boot({ LIVE_FYERS_PILOT_TICKET: JSON.stringify({ ...raw, ticket: { ...ticket, id: 'different-ticket' } }) });
  assert.match((await restarted.call(status, { headers: { authorization } })).body, /RECONCILE_REQUIRED/);
  assert.match((await restarted.request(preview)).body, /PILOT_ALREADY_ATTEMPTED/);
  assert.equal(f.sends(), 1);
});

test('a successful response gives a searchable ID, not a fill or protection claim', async t => {
  const f = fixture(t);
  const app = await f.boot();
  assert.match((await app.request(preview)).body, /PILOT_FYERS_SESSION_UNAVAILABLE/);
  await app.connect();
  const nonce = nonceOf(await app.request(preview));
  const result = await app.request(submit, confirm(nonce));
  assert.equal(result.statusCode, 202);
  assert.match(result.body, /acknowledged order 10001001/);
  assert.match(result.body, /Fill and broker-side protection are not verified/);
  assert.equal(f.sends(), 1);
});

test('the journal rejects a second pilot even when a separate process attempts a different ID', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-one-slot-'));
  const file = join(dir, 'journal.sqlite');
  const first = openOrderJournal(file, { singleIntent: true });
  const second = openOrderJournal(file, { singleIntent: true });
  t.after(() => { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(first.first(), null);
  assert.equal(second.first(), null);
  first.create({ id: 'pilot:one', quantity: 65 });
  assert.throws(() => second.create({ id: 'pilot:two', quantity: 65 }), /DUPLICATE_ORDER_INTENT/);
});

test('expired FYERS token returns a readable reconnect instruction without exposing broker response fields', async t => {
  const f = fixture(t);
  const app = await f.boot({ LIVE_FYERS_ONE_ORDER_PILOT: '' });
  await app.connect();
  f.broker.ordersError = { status: 200, body: { s: 'error', code: -8, message: 'private broker detail' } };
  const check = await app.request('/live/fyers/check');
  assert.equal(check.statusCode, 409);
  assert.match(check.body, /Orders: SESSION EXPIRED \(HTTP 200, FYERS code -8\)/);
  assert.match(check.body, /Positions: OK \(0 open\)/);
  assert.match(check.body, /Account observation: UNVERIFIED/);
  assert.match(check.body, /click Connect FYERS/);
  assert.doesNotMatch(check.body, /private broker detail|FLAT; NO WORKING ORDERS/);
  const stop = await app.request('/live/fyers/pilot-check', 'entryId=100001&stopId=100002');
  assert.equal(stop.statusCode, 409);
  assert.match(stop.body, /Stop protection: UNVERIFIED/);
  assert.equal(f.sends(), 0);
});

test('a broker timeout or upstream 502 stays visible to the operator as a failed check', async t => {
  const f = fixture(t);
  const app = await f.boot({ LIVE_FYERS_ONE_ORDER_PILOT: '' });
  await app.connect();
  f.broker.ordersTimeout = true;
  const timeout = await app.request('/live/fyers/check');
  assert.equal(timeout.statusCode, 424);
  assert.match(timeout.body, /Orders: TIMEOUT/);
  f.broker.ordersTimeout = false;
  f.broker.ordersError = { status: 502, body: { s: 'error', code: -50 } };
  const badGateway = await app.request('/live/fyers/check');
  assert.equal(badGateway.statusCode, 424);
  assert.match(badGateway.body, /Orders: FAILED \(HTTP 502, FYERS code -50\)/);
  assert.match(badGateway.body, /No order was submitted/);
  assert.equal(f.sends(), 0);
});
