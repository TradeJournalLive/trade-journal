'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyOfflineBoot } = require('../scripts/ovh-shadow-smoke.cjs');

const idle = () => ({
  mode: 'SHADOW', realOrdersEnabled: false, runnerStatus: 'RUNNING', lastFailure: null,
  pendingSignals: 0, pendingReports: 0, feed: { configured: false, tickCount: 0 },
  strategies: { current: { enabled: false, positionOpen: false }, hams: { enabled: false, positionOpen: false } },
  staging: { isolated: true, productionStateImported: false, reportingDestination: 'NOT_CONFIGURED',
    selftest: { status: 'PASSED', synthetic: true, externalRequests: 0 },
    phase: 'AWAITING_FYERS_CONFIGURATION', setup: { adminConfiguration: 'READY' },
    installationId: 'e7a8a367-6040-4f9e-b172-2ecd6e28c08c', bootCount: 1, freeBytes: 2 ** 31 },
});

test('offline boot and exactly one restart verify the same private installation', () => {
  const health = idle();
  const before = verifyOfflineBoot(health);
  assert.equal(before.restartVerified, false);
  health.staging.bootCount++;
  health.staging.storageSurvivedPriorBoot = true;
  assert.equal(verifyOfflineBoot(health, before).restartVerified, true);
  health.staging.installationId = 'e7a8a367-6040-4f9e-b172-2ecd6e28c08d';
  assert.throws(() => verifyOfflineBoot(health, before), /SHADOW_RESTART_NOT_VERIFIED/);
});

test('an unsafe or incomplete boot cannot report ready', () => {
  for (const [mutate, error] of [
    [h => { h.realOrdersEnabled = true; }, /SHADOW_ISOLATION_NOT_VERIFIED/],
    [h => { h.staging.productionStateImported = true; }, /SHADOW_ISOLATION_NOT_VERIFIED/],
    [h => { h.staging.selftest.externalRequests = 1; }, /OFFLINE_SELFTEST_NOT_VERIFIED/],
    [h => { h.lastFailure = { code: 'BOOT_FAILED' }; }, /OFFLINE_SELFTEST_NOT_VERIFIED/],
    [h => { h.feed.configured = true; }, /SHADOW_NOT_IDLE/],
    [h => { h.strategies.hams.enabled = true; }, /SHADOW_NOT_IDLE/],
    [h => { h.pendingReports = 1; }, /SHADOW_NOT_IDLE/],
    [h => { h.staging.freeBytes = 256; }, /SHADOW_STORAGE_OR_ADMIN_NOT_READY/],
  ]) {
    const health = idle();
    mutate(health);
    assert.throws(() => verifyOfflineBoot(health), error);
  }
});
