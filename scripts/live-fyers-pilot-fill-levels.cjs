'use strict';

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function fillPricePaise(price) {
  if (!Number.isFinite(price)) return null;
  const scaled = price * 100;
  const paise = Math.round(scaled);
  return positiveInteger(paise) && Math.abs(scaled - paise) < 1e-6 ? paise : null;
}

function calculatePilotFillLevels(response, entry, { tickPaise, limitPaise, stopOffsetPaise, targetOffsetPaise }) {
  if (![tickPaise, limitPaise, stopOffsetPaise, targetOffsetPaise].every(positiveInteger) ||
      [limitPaise, stopOffsetPaise, targetOffsetPaise].some(price => price % tickPaise))
    return { status: 'INVALID_PRICE_CONFIG' };
  if (typeof entry?.id !== 'string' || !/^\d{6,32}$/.test(entry.id) ||
      typeof entry.symbol !== 'string' || !/^NSE:NIFTY\d+[A-Z0-9]*(?:CE|PE)$/.test(entry.symbol) ||
      entry.productType !== 'INTRADAY' || entry.side !== 1 || entry.type !== 1 ||
      !positiveInteger(entry.filledQty) || !positiveInteger(entry.qty) || entry.filledQty > entry.qty)
    return { status: 'ENTRY_FILL_UNCONFIRMED' };
  if (response?.s !== 'ok' || response.code !== 200 || !Array.isArray(response.tradeBook))
    return { status: 'TRADE_BOOK_UNAVAILABLE' };

  let quantity = 0;
  let costPaise = 0;
  const seen = new Set();
  for (const trade of response.tradeBook) {
    if (trade?.orderNumber !== entry.id) continue;
    const price = fillPricePaise(trade.tradePrice);
    if (trade.symbol !== entry.symbol || trade.productType !== entry.productType || trade.side !== entry.side ||
        typeof trade.tradeNumber !== 'string' || !trade.tradeNumber.trim() || seen.has(trade.tradeNumber) ||
        !positiveInteger(trade.tradedQty) || price === null || price > limitPaise || price % tickPaise)
      return { status: 'TRADE_FILL_CONFLICT' };
    seen.add(trade.tradeNumber);
    quantity += trade.tradedQty;
    costPaise += price * trade.tradedQty;
    if (quantity > entry.filledQty || !positiveInteger(costPaise)) return { status: 'TRADE_FILL_CONFLICT' };
  }
  if (quantity !== entry.filledQty) return { status: 'FILL_QUANTITY_MISMATCH' };

  const averageFillPaise = costPaise / quantity;
  if (costPaise % quantity || averageFillPaise % tickPaise)
    return { status: 'AVERAGE_FILL_OFF_TICK', quantity, averageFillPaise };
  const stopTriggerPaise = averageFillPaise - stopOffsetPaise;
  const targetPaise = averageFillPaise + targetOffsetPaise;
  if (!positiveInteger(stopTriggerPaise) || !positiveInteger(targetPaise))
    return { status: 'INVALID_EXIT_LEVELS' };
  // These are expected prices, not evidence of active broker-side exits.
  return { status: 'EXPECTED_LEVELS', quantity, averageFillPaise, stopTriggerPaise, targetPaise };
}

module.exports = { calculatePilotFillLevels, fillPricePaise };
