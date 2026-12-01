'use strict';

function verifyPilotProtection(orders, positions, entryId, stopId) {
  if (![entryId, stopId].every(id => /^\d{6,32}$/.test(id ?? '')) || entryId === stopId)
    return 'INVALID_ORDER_IDS';
  const entries = orders.filter(row => row.id === entryId);
  const stops = orders.filter(row => row.id === stopId);
  if (entries.length !== 1 || stops.length !== 1) return 'ORDER_MISSING_OR_AMBIGUOUS';
  const [entry] = entries;
  const [stop] = stops;
  const qty = entry.filledQty;
  if (!/^NSE:NIFTY\d+[A-Z0-9]*(?:CE|PE)$/.test(entry.symbol) ||
      entry.productType !== 'INTRADAY' || entry.side !== 1 || entry.type !== 1 ||
      !Number.isSafeInteger(qty) || qty <= 0 || !Number.isSafeInteger(entry.qty) ||
      !((entry.status === 2 && qty === entry.qty && entry.remainingQuantity === 0) ||
        (entry.status === 1 && qty < entry.qty))) return 'ENTRY_NOT_CONFIRMED_TERMINAL';
  if (stop.symbol !== entry.symbol || stop.productType !== entry.productType ||
      stop.side !== -1 || stop.type !== 4 || stop.status !== 6 || stop.orderValidity !== 'DAY' ||
      ![false, 'False'].includes(stop.offlineOrder) || stop.filledQty !== 0 ||
      stop.qty !== qty || stop.remainingQuantity !== qty ||
      !Number.isFinite(stop.stopPrice) || !Number.isFinite(stop.limitPrice) ||
      stop.limitPrice <= 0 || stop.stopPrice < stop.limitPrice) return 'STOP_NOT_MATCHED';
  if (orders.some(row => row !== stop && row.symbol === entry.symbol && [4, 6].includes(row.status)))
    return 'OTHER_WORKING_ORDER';
  const matching = positions.filter(row => row.symbol === entry.symbol && row.netQty !== 0);
  if (matching.length !== 1 || matching[0].productType !== entry.productType ||
      matching[0].netQty !== qty) return 'POSITION_NOT_MATCHED';
  return 'MATCHING_STOP_OBSERVED';
}

module.exports = { verifyPilotProtection };
