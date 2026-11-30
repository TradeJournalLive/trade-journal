'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { createIndependentPaperHttp, deliveryCredential } = require('../scripts/independent-paper-http.cjs');
const { IndependentPaperStore } = require('../scripts/independent-paper-store.cjs');
const { createStageWeb } = require('../scripts/independent-paper-stage-web.cjs');

function post(server, body) {
  return new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method: 'POST', url: '/api/v1/webhooks/tradingview', headers: {} });
    const res = {
      writeHead(status) { this.status = status; },
      end(json) { resolve({ status: this.status, body: JSON.parse(json) }); }
    };
    server.emit('request', req, res);
  });
}

test('retired diagnostic key cannot post; strategy key and persisted database are unchanged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'diagnostic-rotation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'shadow.sqlite');
  const webhookSecret = 'fixture-existing-strategy-secret';
  const owner = createHash('sha256').update(webhookSecret).digest('hex');
  const old = new IndependentPaperStore(file, owner);
  old.receive('hams', { id: 'existing-hams' });
  old.probe('shadow-check-old');
  old.close();
  const store = new IndependentPaperStore(file, owner);
  t.after(() => store.close());
  const server = createIndependentPaperHttp({
    webhookSecret, adminToken: 'fixture-private-admin-token-long-enough',
    engine: { store, signal: (strategy, payload) => store.receive(strategy, { id: payload.signalId }) }
  });
  const diagnostic = { strategyId: 'independent_delivery_check_v1', signalId: 'shadow-check-new', metadata: { diagnostic: true } };
  const oldDiagnostic = createHmac('sha256', webhookSecret).update('shadow-delivery-only-v1').digest('hex');
  const newDiagnostic = deliveryCredential(webhookSecret);
  assert.equal((await post(server, { ...diagnostic, secret: oldDiagnostic })).status, 401);
  assert.equal((await post(server, { ...diagnostic, secret: newDiagnostic })).status, 202);
  const hams = { signalId: 'new-hams', metadata: { hamsFinalPaper: { kind: 'SIGNAL' } } };
  assert.equal((await post(server, { ...hams, secret: newDiagnostic })).status, 401);
  assert.equal((await post(server, { ...hams, secret: webhookSecret })).status, 202);
  assert.deepEqual(store.recentSignals().map(row => row.id), ['new-hams', 'existing-hams']);
  assert.equal(store.probeHealth().count, 2);
});

test('diagnostic message is hidden by default in the signed-in panel', async () => {
  const origin = 'https://stage.example';
  const password = 'fixture-admin-password-not-for-production';
  const webhookSecret = 'fixture-existing-strategy-secret';
  const engine = {
    store: { recentSignals: () => [], probeHealth: () => ({ count: 0 }) },
    read: () => ({ state: { rules: { balance: 0, trades: [], decisions: [] } } })
  };
  const web = createStageWeb({ origin, password, webhookSecret, sessionFile: '/nonexistent/session', getEngine: () => engine });
  async function request(url, method, headers, body = '') {
    const req = Readable.from([Buffer.from(body)]);
    Object.assign(req, { url, method, headers });
    const result = { headers: {} };
    const res = {
      setHeader(key, value) { result.headers[key] = value; },
      writeHead(status, headers) { Object.assign(result.headers, headers); result.status = status; },
      end(html) { result.html = html; }
    };
    assert.equal(await web.handle(req, res), true);
    return result;
  }
  const publicPage = await request('/stage', 'GET', {});
  assert.doesNotMatch(publicPage.html, /delivery-message/);
  const login = await request('/stage/login', 'POST', { origin }, new URLSearchParams({ password }).toString());
  const cookie = login.headers['set-cookie'].split(';')[0];
  const page = await request('/stage', 'GET', { cookie });
  assert.match(page.html, /<details id="delivery-details">.*<textarea id="delivery-message".*<\/details>/);
  assert.match(page.html, /shadow-check-hams-v2/);
  assert.ok(page.html.includes(deliveryCredential(webhookSecret)));
});
