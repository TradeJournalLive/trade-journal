'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createService } = require('../scripts/live-fyers-service.cjs');
const { runOrderRehearsal } = require('../scripts/live-fyers-rehearsal-check.cjs');

function makePrivateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'live-order-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rehearsal verifies all six cases, removes test files and leaves no trading state', async t => {
  const dir = makePrivateDir(t);
  const check = await runOrderRehearsal(dir);
  assert.deepEqual(check, { status: 'PASSED', checks: [
    'STALE_ACCOUNT_BLOCKED', 'ACKNOWLEDGEMENT_IS_NOT_A_FILL', 'PARTIAL_FILL_SIZES_STOP',
    'LOST_ACK_NOT_RETRIED_AFTER_RESTART', 'WORKING_REMAINDER_AND_LATE_FILL_BLOCK_PROTECTION',
    'TERMINAL_PARTIAL_FILL_AND_EXACT_STOP_MATCH'
  ] });
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(await runOrderRehearsal(join(dir, 'absent')), {
    status: 'FAILED', checks: [], failedStep: 'PRIVATE_JOURNAL'
  });
});

test('live endpoint requires operator and exact origin; never uses a FYERS fetcher', async t => {
  const dir = makePrivateDir(t);
  const origin = 'https://example.test';
  const password = 'example-only-operator-password';
  let requests = 0;
  const server = await createService({
    LIVE_FYERS_DATA_DIR: dir, LIVE_OPERATOR_PASSWORD: password, LIVE_TOKEN_KEY: '0'.repeat(64),
    LIVE_FYERS_APP_ID: 'EXAMPLE-200', LIVE_FYERS_SECRET: 'fixture',
    LIVE_FYERS_REDIRECT_URL: origin + '/live/fyers/callback'
  }, { fetcher: async () => { requests++; throw Error('unexpected broker request'); } });
  const authorization = 'Basic ' + Buffer.from('operator:' + password).toString('base64');
  const handler = server.listeners('request')[0];
  async function request(url, method, headers = {}) {
    const response = { setHeader() {}, end(body) { this.body = body; } };
    await handler({ url, method, headers }, response);
    return response;
  }
  const endpoint = '/live/rehearsal/check';
  const health = await request('/health', 'GET');
  assert.equal(health.statusCode, 200);
  assert.match(health.body, /Startup order rehearsal: PASSED \(6 checks passed; zero broker requests\)/);
  assert.match(health.body, /Order submission disabled/);
  assert.equal(requests, 0);
  assert.equal((await request(endpoint, 'POST', { origin })).statusCode, 401);
  assert.equal((await request(endpoint, 'POST', { authorization })).statusCode, 403);
  assert.equal((await request(endpoint, 'POST', { authorization, origin: 'https://other.test' })).statusCode, 403);
  assert.equal((await request(endpoint, 'GET', { authorization, origin })).statusCode, 404);
  assert.match((await request('/live', 'GET', { authorization })).body, /Run simulated order check/);
  assert.deepEqual(readdirSync(dir), []);
  const result = await request(endpoint, 'POST', { authorization, origin });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { ...await runOrderRehearsal(dir), synthetic: true,
    brokerRequests: 0, orderSubmission: false });
  assert.equal(requests, 0);
  assert.deepEqual(readdirSync(dir), []);
});
