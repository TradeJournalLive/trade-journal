'use strict';

const { calculatePilotFillLevels, fillPricePaise } = require('./live-fyers-pilot-fill-levels.cjs');

const orderId = /^\d{6,32}$/;
const pilotContract = /^NSE:NIFTY\d[A-Z0-9]{1,29}(?:CE|PE)$/;
const pilotRules = { limitPaise: 14500, stopOffsetPaise: 200, targetOffsetPaise: 1000 };

function identifyPilotEntry(orders, entryId) {
  if (typeof entryId !== 'string' || !orderId.test(entryId)) return undefined;
  const rows = orders.filter(row => row.id === entryId);
  if (rows.length !== 1) return undefined;
  const [entry] = rows;
  const limit = fillPricePaise(entry.limitPrice);
  if (typeof entry.symbol !== 'string' || !pilotContract.test(entry.symbol) || entry.side !== 1 || entry.type !== 1 ||
      entry.productType !== 'INTRADAY' || ![false, 'False'].includes(entry.offlineOrder) ||
      limit === null || limit > pilotRules.limitPaise) return undefined;
  return entry;
}

function observePilotExits({ orders, positions, tradeBook, entryId, instrument }) {
  const entry = identifyPilotEntry(orders, entryId);
  if (!entry) return { status: 'ENTRY_NOT_MATCHED' };
  if (instrument?.symbol !== entry.symbol || instrument.lotSize !== entry.qty)
    return { status: 'PILOT_LOT_NOT_MATCHED' };

  const levels = calculatePilotFillLevels({ s: 'ok', code: 200, tradeBook }, entry, {
    ...pilotRules, tickPaise: instrument.tickSizePaise, limitPaise: fillPricePaise(entry.limitPrice)
  });
  if (levels.status !== 'EXPECTED_LEVELS') return levels;
  const { quantity, averageFillPaise, stopTriggerPaise, targetPaise } = levels;
  const result = status => ({ ...levels, status });
  if (fillPricePaise(entry.tradedPrice) !== averageFillPaise) return result('ORDER_TRADE_BOOK_PRICE_MISMATCH');
  const terminal = (entry.status === 2 && quantity === entry.qty && entry.remainingQuantity === 0) ||
    (entry.status === 1 && quantity < entry.qty && [0, entry.qty - quantity].includes(entry.remainingQuantity));
  if (!terminal) return result('ENTRY_NOT_TERMINAL');

  const open = positions.filter(row => row.symbol === entry.symbol && row.netQty !== 0);
  if (open.length !== 1 || open[0].productType !== entry.productType || open[0].netQty !== quantity)
    return result('POSITION_QUANTITY_NOT_MATCHED');

  const active = orders.filter(row => row.symbol === entry.symbol && [4, 6].includes(row.status));
  const linked = active.filter(row => row.parentId === entry.id);
  if (linked.length !== active.length) return result('OTHER_WORKING_ORDER');
  if (linked.length !== 2) return result('LINKED_EXITS_NOT_OBSERVED');
  if (linked.some(row => typeof row.id !== 'string' || !orderId.test(row.id) || row.id === entry.id ||
      orders.filter(order => order.id === row.id).length !== 1 || row.status !== 6 || row.side !== -1 ||
      row.productType !== entry.productType || row.orderValidity !== 'DAY' || ![false, 'False'].includes(row.offlineOrder) ||
      row.qty !== quantity || row.filledQty !== 0 || row.remainingQuantity !== quantity))
    return result('LINKED_EXITS_NOT_PENDING_FOR_FULL_QUANTITY');

  const tickAligned = price => price !== null && price % instrument.tickSizePaise === 0;
  const stop = linked.find(row => {
    if (fillPricePaise(row.stopPrice) !== stopTriggerPaise) return false;
    if (row.type === 3) return row.limitPrice === 0;
    const limit = fillPricePaise(row.limitPrice);
    return row.type === 4 && tickAligned(limit) && limit <= stopTriggerPaise;
  });
  const target = linked.find(row => row.type === 1 && row.stopPrice === 0 && fillPricePaise(row.limitPrice) === targetPaise);
  return result(stop && target ? 'MATCHING_LINKED_EXITS_OBSERVED' : 'LINKED_EXIT_LEVELS_NOT_MATCHED');
}

module.exports = { identifyPilotEntry, observePilotExits };
