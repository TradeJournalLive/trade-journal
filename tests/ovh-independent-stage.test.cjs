'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ovhShadowConfiguration } = require('../scripts/ovh-independent-stage.cjs');

const env = {
  OVH_SHADOW_ORIGIN: 'https://shadow.example.com',
  STATE_DIRECTORY: '/var/lib/trade-journal-shadow',
  OVH_SHADOW_SEED: 'a'.repeat(64),
  OVH_SHADOW_ADMIN_PASSWORD: 'fixture-distinct-admin-password'
};

test('offline boot configuration uses dedicated state and fixed loopback port settings', () => {
  const { origin, workerEnv } = ovhShadowConfiguration({
    ...env, HOME: '/tmp', PORT: '80', NODE_ENV: 'production', UNRELATED_SECRET: 'not-forwarded'
  });
  assert.equal(origin, env.OVH_SHADOW_ORIGIN);
  assert.equal(workerEnv.HOME, env.STATE_DIRECTORY);
  assert.equal(workerEnv.PORT, '3019');
  assert.equal(workerEnv.RIBBON_STAGE_TOKEN, env.OVH_SHADOW_SEED);
  assert.equal(workerEnv.INDEPENDENT_FYERS_APP_ID, undefined);
  assert.equal(workerEnv.UNRELATED_SECRET, undefined);
});

test('refuses production and existing staging variables instead of forwarding them', () => {
  for (const key of ['SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'CLOUD_WORKER_WEBHOOK_SECRET',
    'LIVE_FYERS_APP_ID', 'RIBBON_STAGE_TOKEN', 'INDEPENDENT_PAPER_DB', 'INDEPENDENT_FYERS_TOKEN']) {
    assert.throws(() => ovhShadowConfiguration({ ...env, [key]: 'fixture-should-not-be-visible' }),
      { message: 'PRODUCTION_OR_EXISTING_STAGE_CONFIGURATION_FORBIDDEN' });
  }
});

test('requires a clean HTTPS DNS origin and dedicated persistent directory', () => {
  for (const origin of [undefined, 'http://shadow.example.com', 'https://shadow.example.com/stage',
    'https://shadow.example.com/', 'https://shadow.example.com?token=example',
    'https://user:pass@shadow.example.com', 'https://127.0.0.1', 'https://[::1]', 'https://shadow.localhost',
    'https://shadow.example.com:3019']) {
    assert.throws(() => ovhShadowConfiguration({ ...env, OVH_SHADOW_ORIGIN: origin }), /HTTPS_ORIGIN_REQUIRED/);
  }
  assert.throws(() => ovhShadowConfiguration({ ...env, STATE_DIRECTORY: '/tmp/shadow' }), /STATE_DIRECTORY_REQUIRED/);
});

test('requires distinct private settings and a complete optional FYERS app pair', () => {
  assert.throws(() => ovhShadowConfiguration({ ...env, OVH_SHADOW_SEED: 'too-short' }), /PRIVATE_CONFIGURATION_REQUIRED/);
  assert.throws(() => ovhShadowConfiguration({ ...env, OVH_SHADOW_ADMIN_PASSWORD: env.OVH_SHADOW_SEED }),
    /PRIVATE_CONFIGURATION_REQUIRED/);
  assert.throws(() => ovhShadowConfiguration({ ...env, OVH_SHADOW_FYERS_APP_ID: 'app-fixture' }),
    /FYERS_CONFIGURATION_INCOMPLETE/);
  const { workerEnv } = ovhShadowConfiguration({
    ...env, OVH_SHADOW_FYERS_APP_ID: 'app-fixture', OVH_SHADOW_FYERS_SECRET: 'secret-fixture'
  });
  assert.equal(workerEnv.INDEPENDENT_FYERS_APP_ID, 'app-fixture');
  assert.equal(workerEnv.INDEPENDENT_FYERS_SECRET, 'secret-fixture');
  assert.equal(workerEnv.INDEPENDENT_FYERS_TOKEN, undefined);
});
