'use strict';
const { isIP } = require('node:net');

function ovhShadowConfiguration(env) {
  if (Object.keys(env).some(key => /^(?:SUPABASE_|NEXT_PUBLIC_SUPABASE_|CLOUD_WORKER_|LIVE_FYERS_|RIBBON_STAGE_TOKEN$|INDEPENDENT_)/.test(key) && env[key]))
    throw Error('PRODUCTION_OR_EXISTING_STAGE_CONFIGURATION_FORBIDDEN');

  let url;
  try { url = new URL(env.OVH_SHADOW_ORIGIN); } catch { throw Error('OVH_SHADOW_HTTPS_ORIGIN_REQUIRED'); }
  if (url.protocol !== 'https:' || url.origin !== env.OVH_SHADOW_ORIGIN || url.port ||
      isIP(url.hostname) || url.hostname.startsWith('[') || !url.hostname.includes('.') ||
      url.hostname.endsWith('.') || url.hostname.endsWith('.localhost'))
    throw Error('OVH_SHADOW_HTTPS_ORIGIN_REQUIRED');

  const home = '/var/lib/trade-journal-shadow';
  if (env.STATE_DIRECTORY !== home)
    throw Error('OVH_SHADOW_STATE_DIRECTORY_REQUIRED');
  const seed = env.OVH_SHADOW_SEED;
  const password = env.OVH_SHADOW_ADMIN_PASSWORD;
  if (!/^[a-f0-9]{64}$/.test(seed || '') || typeof password !== 'string' ||
      password.length < 24 || !password.trim() || seed === password)
    throw Error('OVH_SHADOW_PRIVATE_CONFIGURATION_REQUIRED');

  const appId = env.OVH_SHADOW_FYERS_APP_ID;
  const appSecret = env.OVH_SHADOW_FYERS_SECRET;
  if (Boolean(appId) !== Boolean(appSecret)) throw Error('OVH_SHADOW_FYERS_CONFIGURATION_INCOMPLETE');

  // Build a fresh environment rather than forwarding existing worker settings.
  return { origin: url.origin, workerEnv: {
    HOME: home, PORT: '3019', RIBBON_STAGE_TOKEN: seed,
    INDEPENDENT_STAGE_ADMIN_PASSWORD: password,
    INDEPENDENT_FYERS_APP_ID: appId, INDEPENDENT_FYERS_SECRET: appSecret,
    INDEPENDENT_CURRENT_STRATEGY_ID: env.OVH_SHADOW_CURRENT_STRATEGY_ID
  } };
}

if (require.main === module) {
  (async () => {
    const { origin, workerEnv } = ovhShadowConfiguration(process.env);
    const { startCloudwaysStage } = require('./cloudways-independent-stage.cjs');
    const runner = await startCloudwaysStage(workerEnv, { origin });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void runner.close(); });
  })().catch(error => {
    const reason = /^OVH_SHADOW_[A-Z_]+$|^PRODUCTION_OR_EXISTING_STAGE_CONFIGURATION_FORBIDDEN$/.test(error?.message)
      ? error.message : 'OVH_SHADOW_START_FAILED';
    console.error(reason);
    process.exitCode = 1;
  });
}

module.exports = { ovhShadowConfiguration };
