'use strict';
const { DatabaseSync } = require('node:sqlite');
const { startOrder, applyOrderEvent } = require('./live-order-state.cjs');

// Run on a private persistent volume, not the deployment directory.
function openOrderJournal(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('PERSISTENT_ORDER_PATH_REQUIRED');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS order_state (id TEXT PRIMARY KEY, state TEXT NOT NULL)`);
  const read = db.prepare('SELECT state FROM order_state WHERE id=?');
  const insert = db.prepare('INSERT INTO order_state VALUES (?,?) ON CONFLICT(id) DO NOTHING');
  const update = db.prepare('UPDATE order_state SET state=? WHERE id=?');
  const get = id => {
    const row = read.get(id);
    return row ? JSON.parse(row.state) : null;
  };
  return {
    get,
    create(intent) {
      const order = startOrder(intent);
      if (!insert.run(intent.id, JSON.stringify(order)).changes) throw new Error('DUPLICATE_ORDER_INTENT');
      return order;
    },
    apply(id, event) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = get(id);
        if (!current) throw new Error('UNKNOWN_ORDER_INTENT');
        const next = applyOrderEvent(current, event);
        if (next !== current) update.run(JSON.stringify(next), id);
        db.exec('COMMIT');
        return next;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close()
  };
}

module.exports = { openOrderJournal };
