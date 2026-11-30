'use strict';

const statuses = new Map([[1, 'CANCELLED'], [2, 'FILLED'], [5, 'REJECTED'], [6, 'WORKING'], [7, 'CANCELLED']]);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

// Only a successful order-book read can generate a snapshot. A submit acknowledgement cannot.
function mapFyersOrderBook(response, { intent, brokerId, sequence }) {
  const { id, contract, quantity, side, productType, brokerTag, fyersType, triggerPrice, limitPrice } = intent;
  const sideCode = side === 'BUY' ? 1 : side === 'SELL' ? -1 : 0;
  if (!nonempty(id) || !nonempty(contract) || !count(quantity) || !quantity || !sideCode ||
      !nonempty(productType) || ![1, 2, 3, 4].includes(fyersType) || !count(sequence) ||
      (!nonempty(brokerId) && !nonempty(brokerTag))) throw Error('FYERS_ORDER_EXPECTATION_INVALID');
  if (response?.s !== 'ok' || response.code !== 200 || !Array.isArray(response.orderBook))
    throw Error('FYERS_ORDER_BOOK_UNAVAILABLE');

  const matching = response.orderBook.filter(row => nonempty(brokerId) ? row?.id === brokerId : row?.orderTag === brokerTag);
  if (matching.length !== 1) throw Error(matching.length ? 'FYERS_ORDER_AMBIGUOUS' : 'FYERS_ORDER_NOT_FOUND');
  const row = matching[0];
  if (!nonempty(row.id) || (nonempty(brokerTag) && row.orderTag !== brokerTag) ||
      row.symbol !== contract || row.qty !== quantity || row.side !== sideCode ||
      row.productType !== productType || row.type !== fyersType)
    throw Error('FYERS_ORDER_MISMATCH');
  if ((fyersType === 3 || fyersType === 4) &&
      (!Number.isFinite(triggerPrice) || triggerPrice <= 0 || row.stopPrice !== triggerPrice ||
        row.orderValidity !== 'DAY' || row.offlineOrder !== false)) throw Error('FYERS_STOP_MISMATCH');
  if ((fyersType === 1 || fyersType === 4) &&
      (!Number.isFinite(limitPrice) || limitPrice <= 0 || row.limitPrice !== limitPrice))
    throw Error('FYERS_LIMIT_MISMATCH');

  if (row.status === 4) throw Error('FYERS_ORDER_IN_TRANSIT');
  const status = statuses.get(row.status);
  if (!status) throw Error('FYERS_ORDER_STATUS_UNKNOWN');
  const filled = row.filledQty;
  if (!count(filled) || filled > quantity || (status === 'FILLED') !== (filled === quantity) ||
      (status === 'REJECTED' && filled !== 0) ||
      (status === 'WORKING' && row.remainingQuantity !== quantity - filled))
    throw Error('FYERS_ORDER_QUANTITY_MISMATCH');

  return { type: 'BROKER_SNAPSHOT', intentId: id, brokerId: row.id, sequence, status, filled };
}

// The caller owns a monotonic read sequence and serializes polls per order.
function reconcileFyersOrder(journal, intentId, response, { brokerId, sequence }) {
  const current = journal.get(intentId);
  if (!current) throw Error('UNKNOWN_ORDER_INTENT');
  if (current.brokerId && brokerId && current.brokerId !== brokerId) throw Error('FYERS_ORDER_MISMATCH');
  const event = mapFyersOrderBook(response, { intent: current.intent, brokerId: current.brokerId ?? brokerId, sequence });
  return journal.apply(intentId, event);
}

module.exports = { mapFyersOrderBook, reconcileFyersOrder };
