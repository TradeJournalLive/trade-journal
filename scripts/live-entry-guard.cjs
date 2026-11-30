'use strict';

// Consumes a normalized, broker-reconciled snapshot. Never sends an order.
function assessLiveEntry(snapshot, now, maxAgeMs = 5000) {
  const blocked = reason => ({ entryAllowed: false, reason });
  const fresh = at => Number.isSafeInteger(at) && at >= 0 && at <= now && now - at <= maxAgeMs;
  const qty = value => Number.isSafeInteger(value) && value >= 0;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 ||
      !snapshot || !fresh(snapshot.ordersAt) || !fresh(snapshot.positionsAt))
    return blocked('BROKER_SNAPSHOT_STALE');
  if (snapshot.reconciled !== true || snapshot.unresolvedOrder !== false)
    return blocked('BROKER_RECONCILIATION_REQUIRED');
  const { brokerQuantity, trackedQuantity, confirmedStopQuantity } = snapshot;
  if (![brokerQuantity, trackedQuantity, confirmedStopQuantity].every(qty) ||
      brokerQuantity !== trackedQuantity)
    return blocked('POSITION_MISMATCH');
  if (confirmedStopQuantity !== brokerQuantity)
    return blocked(confirmedStopQuantity < brokerQuantity ? 'STOP_UNDER_COVERED' : 'STOP_OVER_COVERED');
  if (brokerQuantity !== 0) return blocked('POSITION_ALREADY_OPEN');
  if (snapshot.workingOrder !== false) return blocked('WORKING_ORDER_PRESENT');
  return { entryAllowed: true, reason: 'FLAT_AND_RECONCILED' };
}

module.exports = { assessLiveEntry };
