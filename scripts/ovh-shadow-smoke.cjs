'use strict';

const { readFileSync } = require('node:fs');

function verifyOfflineBoot(health, previous) {
  const { staging, strategies, feed } = health;
  if (health.mode !== 'SHADOW' || health.realOrdersEnabled !== false ||
      staging?.isolated !== true || staging.productionStateImported !== false ||
      staging.reportingDestination !== 'NOT_CONFIGURED') throw Error('SHADOW_ISOLATION_NOT_VERIFIED');
  if (health.runnerStatus !== 'RUNNING' || health.lastFailure !== null ||
      staging.selftest?.status !== 'PASSED' || staging.selftest.synthetic !== true ||
      staging.selftest.externalRequests !== 0) throw Error('OFFLINE_SELFTEST_NOT_VERIFIED');
  if (staging.phase !== 'AWAITING_FYERS_CONFIGURATION' || feed?.configured !== false ||
      feed.tickCount !== 0 || health.pendingSignals !== 0 || health.pendingReports !== 0 ||
      !strategies || Object.keys(strategies).sort().join(',') !== 'current,hams' ||
      Object.values(strategies).some(s => s?.enabled !== false || s.positionOpen !== false)) {
    throw Error('SHADOW_NOT_IDLE');
  }
  if (staging.setup?.adminConfiguration !== 'READY' ||
      !/^[a-f0-9-]{36}$/.test(staging.installationId || '') ||
      !Number.isSafeInteger(staging.bootCount) || staging.bootCount < 1 ||
      !Number.isSafeInteger(staging.freeBytes) || staging.freeBytes < 1024 ** 3) {
    throw Error('SHADOW_STORAGE_OR_ADMIN_NOT_READY');
  }
  if (previous && (previous.status !== 'PASSED' || previous.mode !== 'SHADOW' ||
      previous.installationId !== staging.installationId || !Number.isSafeInteger(previous.bootCount) ||
      staging.bootCount !== previous.bootCount + 1 || staging.storageSurvivedPriorBoot !== true)) {
    throw Error('SHADOW_RESTART_NOT_VERIFIED');
  }
  return { status: 'PASSED', mode: health.mode, installationId: staging.installationId,
    bootCount: staging.bootCount, restartVerified: Boolean(previous), freeBytes: staging.freeBytes };
}

if (require.main === module) {
  (async () => {
    if (process.argv.length > 3) throw Error('USAGE: node scripts/ovh-shadow-smoke.cjs [previous-smoke.json]');
    const previous = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : undefined;
    const response = await fetch('http://127.0.0.1:3019/health', {
      redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw Error('SHADOW_HEALTH_HTTP_' + response.status);
    console.log(JSON.stringify(verifyOfflineBoot(await response.json(), previous)));
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { verifyOfflineBoot };
