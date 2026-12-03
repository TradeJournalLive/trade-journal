'use strict';

const { createHash } = require('node:crypto');
const { assessLiveEntry } = require('./live-entry-guard.cjs');

const syncOrdersUrl = 'https://api-t1.fyers.in/api/v3/orders/sync';
const positiveInt = value => Number.isSafeInteger(value) && value > 0;

function preparePilotOrder(ticket, instrument) {
  const { id, contract, limitPaise, stopOffsetPaise, targetOffsetPaise, maxPremiumPaise } = ticket ?? {};
  const { symbol, lotSize, tickSizePaise } = instrument ?? {};
  const tickAligned = value => positiveInt(value) && value % tickSizePaise === 0;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,48}$/.test(id) ||
      typeof contract !== 'string' || !/^NSE:NIFTY[0-9][A-Z0-9]*(CE|PE)$/.test(contract) ||
      symbol !== contract || !positiveInt(lotSize) || !positiveInt(tickSizePaise) ||
      !tickAligned(limitPaise) || !tickAligned(stopOffsetPaise) || stopOffsetPaise >= limitPaise ||
      !tickAligned(targetOffsetPaise) || !positiveInt(limitPaise + targetOffsetPaise) || !positiveInt(maxPremiumPaise)) {
    throw Error('INVALID_PILOT_TICKET');
  }
  const premium = limitPaise * lotSize;
  if (!positiveInt(premium) || premium > maxPremiumPaise) throw Error('PILOT_PREMIUM_CAP_EXCEEDED');
  const orderTag = 'P' + createHash('sha256').update(id).digest('hex').slice(0, 29);
  return {
    intent: { id: 'pilot:' + id, mode: 'PILOT', contract, quantity: lotSize, side: 'BUY',
      fyersType: 1, productType: 'INTRADAY', limitPrice: limitPaise / 100, brokerTag: '1:' + orderTag,
      stopOffsetPaise, targetOffsetPaise, maxPremiumPaise },
    payload: { symbol, qty: lotSize, type: 1, side: 1, productType: 'INTRADAY',
      limitPrice: limitPaise / 100, stopPrice: 0, stopLoss: stopOffsetPaise / 100,
      takeProfit: targetOffsetPaise / 100, validity: 'DAY', disclosedQty: 0,
      offlineOrder: false, isSliceOrder: false, orderTag }
  };
}

// Not mounted in the service. Only an operator-owned pilot can supply a fresh approval and broker snapshot.
async function submitApprovedPilot({ enabled, approval, instrument, snapshot, journal, fetcher, appId, accessToken,
  clock = Date.now }) {
  if (enabled !== true) throw Error('PILOT_DISABLED');
  const now = clock();
  const { approvedAt, expiresAt, ticket } = approval ?? {};
  if (!positiveInt(now) || !positiveInt(approvedAt) || !positiveInt(expiresAt) ||
      approvedAt > now || expiresAt <= now || expiresAt - approvedAt > 60000) throw Error('PILOT_APPROVAL_EXPIRED');
  const gate = assessLiveEntry(snapshot, now);
  if (!gate.entryAllowed) throw Error(gate.reason);
  if (typeof fetcher !== 'function' || typeof appId !== 'string' || !/^[A-Z0-9]+-200$/i.test(appId) ||
      typeof accessToken !== 'string' || !/^[A-Za-z0-9._~+\/=\-]{1,8192}$/.test(accessToken)) {
    throw Error('PILOT_CONNECTION_NOT_CONFIGURED');
  }
  const { intent, payload } = preparePilotOrder(ticket, instrument);

  // The order tag helps lookup, but the durable intent is what prevents a second POST.
  journal.create(intent);
  journal.apply(intent.id, { type: 'SUBMISSION_STARTED' });
  let ack;
  try {
    const response = await fetcher(syncOrdersUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: appId + ':' + accessToken, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload)
    });
    if (response.ok) ack = await response.json();
  } catch { /* A timeout, disconnect or unreadable acknowledgement must not cause resubmission. */ }

  const acknowledged = ack?.s === 'ok' && ack.code === 1101 &&
    typeof ack.id === 'string' && /^\d{1,32}$/.test(ack.id);
  const order = journal.apply(intent.id, acknowledged
    ? { type: 'SUBMISSION_ACKNOWLEDGED', intentId: intent.id, brokerId: ack.id }
    : { type: 'SUBMISSION_UNKNOWN' });
  return { order, acknowledged, executed: 'UNVERIFIED', protection: 'UNVERIFIED' };
}

module.exports = { preparePilotOrder, submitApprovedPilot };
