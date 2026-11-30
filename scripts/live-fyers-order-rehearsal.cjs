'use strict';
const { createHash } = require('node:crypto');
const { assessLiveEntry } = require('./live-entry-guard.cjs');
const { reconcileFyersOrder } = require('./live-fyers-orderbook.cjs');

function fyersOrderPayload(intent, instrument) {
  if (intent?.mode !== 'REHEARSAL' || typeof intent.id !== 'string' || !intent.id.trim())
    throw Error('REHEARSAL_ONLY');
  const { contract, quantity, side, fyersType, limitPricePaise, triggerPricePaise = 0 } = intent;
  const { symbol, lotSize, tickSizePaise } = instrument ?? {};
  const validPrice = n => Number.isSafeInteger(n) && n > 0 && n % tickSizePaise === 0;
  if (typeof contract !== 'string' || !/^NSE:NIFTY[0-9][A-Z0-9]*(CE|PE)$/.test(contract) ||
      symbol !== contract || !Number.isSafeInteger(lotSize) || lotSize <= 0 ||
      !Number.isSafeInteger(tickSizePaise) || tickSizePaise <= 0 ||
      !Number.isSafeInteger(quantity) || quantity <= 0 || quantity % lotSize !== 0 ||
      !validPrice(limitPricePaise)) throw Error('INVALID_FYERS_REHEARSAL_ORDER');
  if (fyersType === 1 ? side !== 'BUY' || triggerPricePaise !== 0 :
    fyersType !== 4 || side !== 'SELL' || !validPrice(triggerPricePaise) ||
    limitPricePaise > triggerPricePaise) throw Error('INVALID_FYERS_REHEARSAL_ORDER');

  const orderTag = 'H' + createHash('sha256').update(intent.id).digest('hex').slice(0, 29);
  const payload = {
    symbol: contract, qty: quantity, type: fyersType, side: side === 'BUY' ? 1 : -1,
    productType: 'INTRADAY', limitPrice: limitPricePaise / 100, stopPrice: triggerPricePaise / 100,
    validity: 'DAY', disclosedQty: 0, offlineOrder: false, isSliceOrder: false, orderTag
  };
  return {
    payload,
    journalIntent: { ...intent, productType: payload.productType, limitPrice: payload.limitPrice,
      triggerPrice: payload.stopPrice, brokerTag: '1:' + orderTag }
  };
}

// No broker network client is provided by this module or mounted in the live HTTP service.
function createFyersOrderRehearsal({ journal, simulateSubmit, clock = Date.now }) {
  if (typeof simulateSubmit !== 'function') throw Error('REHEARSAL_SIMULATOR_REQUIRED');
  const result = order => ({ order, orderSubmission: false });
  async function send(intent, instrument) {
    const { payload, journalIntent } = fyersOrderPayload(intent, instrument);
    journal.create(journalIntent);
    journal.apply(intent.id, { type: 'SUBMISSION_STARTED' });
    let ack;
    try { ack = await simulateSubmit(payload); } catch { /* Lost acknowledgement: reconcile before acting. */ }
    const acknowledged = ack?.s === 'ok' && ack.code === 1101 && typeof ack.id === 'string' && /^\d+$/.test(ack.id);
    const event = acknowledged ? { type: 'SUBMISSION_ACKNOWLEDGED', intentId: intent.id, brokerId: ack.id }
      : { type: 'SUBMISSION_UNKNOWN' };
    return result(journal.apply(intent.id, event));
  }
  return {
    async entry(intent, instrument, snapshot) {
      const gate = assessLiveEntry(snapshot, clock());
      if (!gate.entryAllowed) throw Error(gate.reason);
      if (intent?.fyersType !== 1) throw Error('INVALID_FYERS_ENTRY_INTENT');
      return send(intent, instrument);
    },
    async protect(entryId, { triggerPricePaise, limitPricePaise }, instrument) {
      const entry = journal.get(entryId);
      if (entry?.intent.mode !== 'REHEARSAL' || entry.intent.fyersType !== 1 || !entry.brokerId ||
          !['WORKING', 'FILLED', 'CANCELLED'].includes(entry.status) || entry.filled < 1)
        throw Error('RECONCILED_ENTRY_FILL_REQUIRED');
      return send({ id: 'stop:' + entryId, entryId, mode: 'REHEARSAL', side: 'SELL', fyersType: 4,
        contract: entry.intent.contract, quantity: entry.filled, triggerPricePaise, limitPricePaise }, instrument);
    },
    reconcile(intentId, orderBook, sequence) {
      return result(reconcileFyersOrder(journal, intentId, orderBook, { sequence }));
    }
  };
}

module.exports = { createFyersOrderRehearsal, fyersOrderPayload };
