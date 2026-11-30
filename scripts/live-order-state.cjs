'use strict';

// Pure reducer. It does not submit orders or assume a fill from an acknowledgement.
function startOrder(intent) {
  if (!intent?.id || !Number.isSafeInteger(intent.quantity) || intent.quantity < 1)
    throw new Error('INVALID_ORDER_INTENT');
  return { intent: { ...intent }, status: 'READY', brokerId: null, filled: 0, sequence: -1 };
}

function applyOrderEvent(order, event) {
  if (event.type === 'SUBMISSION_STARTED') {
    if (order.status !== 'READY') throw new Error('RECONCILE_BEFORE_SUBMITTING');
    return { ...order, status: 'SUBMITTING' };
  }
  if (event.type === 'SUBMISSION_UNKNOWN') {
    if (order.status !== 'SUBMITTING') throw new Error('ORDER_NOT_SUBMITTING');
    return { ...order, status: 'RECONCILE_REQUIRED' };
  }
  if (event.type === 'SUBMISSION_ACKNOWLEDGED') {
    if (order.status !== 'SUBMITTING' || event.intentId !== order.intent.id ||
        typeof event.brokerId !== 'string' || !event.brokerId.trim())
      throw new Error('INVALID_ORDER_ACKNOWLEDGEMENT');
    return { ...order, brokerId: event.brokerId, status: 'RECONCILE_REQUIRED' };
  }
  if (event.type !== 'BROKER_SNAPSHOT' || order.status === 'READY')
    throw new Error('INVALID_ORDER_EVENT');
  if (event.intentId !== order.intent.id || !event.brokerId ||
      (order.brokerId && event.brokerId !== order.brokerId))
    throw new Error('BROKER_ORDER_MISMATCH');
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 0)
    throw new Error('INVALID_BROKER_SEQUENCE');
  if (event.sequence <= order.sequence) return order;
  const { filled, status } = event;
  if (!['WORKING', 'FILLED', 'CANCELLED', 'REJECTED'].includes(status) ||
      !Number.isSafeInteger(filled) || filled < order.filled ||
      filled > order.intent.quantity ||
      (status === 'FILLED') !== (filled === order.intent.quantity) ||
      (status === 'REJECTED' && filled !== 0))
    throw new Error('INCONSISTENT_BROKER_SNAPSHOT');
  if (['FILLED', 'CANCELLED', 'REJECTED'].includes(order.status) &&
      (status !== order.status || filled !== order.filled))
    throw new Error('RECONCILE_TERMINAL_ORDER');
  return { ...order, brokerId: event.brokerId, filled, sequence: event.sequence, status };
}

module.exports = { startOrder, applyOrderEvent };
