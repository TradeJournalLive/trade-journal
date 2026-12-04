'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { lstat, open } = require('node:fs/promises');
const { join } = require('node:path');
const { preparePilotOrder, submitApprovedPilot } = require('./live-fyers-pilot-submit.cjs');

const approvalText = 'SUBMIT ONE LIVE ORDER';
const maxWindowMs = 15 * 60000;
const fmtMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const fmtTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'medium' });
const digest = token => createHash('sha256').update(token).digest('hex');

function session(t) {
  const ist = new Date(t + (330 * 60000));
  return { date: ist.toISOString().slice(0, 10), minute: ist.getUTCHours() * 60 + ist.getUTCMinutes(), day: ist.getUTCDay() };
}

function parseConfig(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) throw Error('INVALID_PILOT_CONFIG');
  const { ticket, startsAt, endsAt } = JSON.parse(raw);
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const start = Date.parse(startsAt), end = Date.parse(endsAt);
  if (!iso.test(startsAt) || !iso.test(endsAt) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      new Date(start).toISOString().replace('.000Z', 'Z') !== startsAt ||
      new Date(end).toISOString().replace('.000Z', 'Z') !== endsAt ||
      end <= start || end - start > maxWindowMs) throw Error('INVALID_PILOT_WINDOW');
  const a = session(start), b = session(end);
  if (a.date !== b.date || a.day === 0 || a.day === 6 || a.minute < 560 || b.minute >= 885) throw Error('INVALID_PILOT_WINDOW');
  if (!ticket || typeof ticket.contract !== 'string' || !/^NSE:NIFTY[0-9][A-Z0-9]{1,29}(CE|PE)$/.test(ticket.contract)) {
    throw Error('INVALID_PILOT_CONTRACT');
  }
  if (ticket.protectionBasis !== 'LIMIT_OFFSETS') throw Error('PILOT_PROTECTION_BASIS_UNVERIFIED');
  return { start, end, ticket };
}

function normalizeInstrument(master, contract, end) {
  const item = master?.[contract];
  const expiry = /^(?:\d{10}|\d{13})$/.test(item?.expiryDate ?? '') ? Number(item.expiryDate) : NaN;
  const expiryMs = expiry < 1e12 ? expiry * 1000 : expiry;
  const freeze = Number(item?.qtyFreeze);
  const tick = typeof item?.tickSize === 'number' ? item.tickSize * 100 : NaN;
  if (!item || item.tradeStatus !== 1 || item.exInstType !== 14 || item.optType !== contract.slice(-2) ||
      !(expiryMs > end) || !Number.isSafeInteger(item.minLotSize) || item.minLotSize <= 0 ||
      (item.qtyFreeze !== '' && (!Number.isSafeInteger(freeze) || freeze < item.minLotSize)) ||
      !Number.isSafeInteger(Math.round(tick)) || Math.round(tick) <= 0 || Math.abs(tick - Math.round(tick)) > 1e-8) {
    throw Error('PILOT_CONTRACT_NOT_VERIFIED');
  }
  return { symbol: contract, lotSize: item.minLotSize, tickSizePaise: Math.round(tick) };
}

async function getJson(fetcher, url, authorization, readLimit) {
  const headers = { Accept: 'application/json' };
  if (authorization) headers.Authorization = authorization;
  const response = await fetcher(url, { method: 'GET', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(4500), headers });
  if (!response.ok) throw Error('PILOT_BROKER_READ_FAILED');
  if (!readLimit) return response.json();
  const parts = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > readLimit) throw Error('PILOT_SYMBOL_MASTER_TOO_LARGE');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function readPilotInstrument(fetcher, contract, cutoff) {
  const master = await getJson(fetcher, 'https://public.fyers.in/sym_details/NSE_FO_sym_master.json', null, 96 * 1024 * 1024);
  return normalizeInstrument(master, contract, cutoff);
}

async function createPilotApproval({ raw, dir, appId, fetcher, readToken, readAccount, clock = Date.now }) {
  const config = parseConfig(raw);
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('PILOT_STORAGE_NOT_PRIVATE');
  const file = join(dir, 'fyers-one-order-pilot.sqlite');
  try { await (await open(file, 'wx', 0o600)).close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const store = await lstat(file);
  if (!store.isFile() || store.uid !== process.getuid() || (store.mode & 0o077)) throw Error('PILOT_STORAGE_NOT_PRIVATE');
  const journal = require('./live-order-journal.cjs').openOrderJournal(file, { singleIntent: true });
  let pending;
  let instrumentPromise;
  let previewInProgress = false;

  const assertWindow = now => {
    if (now < config.start || now >= config.end) throw Error('PILOT_WINDOW_CLOSED');
    if (journal.first()) throw Error('PILOT_ALREADY_ATTEMPTED');
  };
  async function loadToken() {
    try { return await readToken(); }
    catch { throw Error('PILOT_FYERS_SESSION_UNAVAILABLE'); }
  }

  async function preflight(token) {
    const at = clock();
    assertWindow(at);
    const [account, market] = await Promise.all([readAccount(token),
      getJson(fetcher, 'https://api-t1.fyers.in/data/marketStatus', appId + ':' + token)]);
    const normal = market?.marketStatus?.filter?.(row => row?.exchange === 10 && row.segment === 11 && row.market_type === 'NORMAL');
    if (market?.s !== 'ok' || market.code !== 200 || normal?.length !== 1 || normal[0].status !== 'OPEN') {
      throw Error('PILOT_MARKET_NOT_OPEN');
    }
    if (account.orders?.error || account.positions?.error ||
        !Number.isSafeInteger(account.orders?.active) || !Number.isSafeInteger(account.positions?.active)) {
      throw Error('PILOT_ACCOUNT_UNVERIFIED');
    }
    if (account.orders.active !== 0 || account.positions.active !== 0) throw Error('PILOT_ACCOUNT_NOT_FLAT');
    if (clock() - at > 5000) throw Error('PILOT_ACCOUNT_STALE');
    return { ordersAt: at, positionsAt: at, brokerQuantity: 0, trackedQuantity: 0,
      confirmedStopQuantity: 0, workingOrder: false, reconciled: true, unresolvedOrder: false };
  }

  return {
    close: () => journal.close(),
    state: () => journal.first(),
    async preview() {
      assertWindow(clock());
      if (previewInProgress) throw Error('PILOT_PREVIEW_IN_PROGRESS');
      previewInProgress = true;
      try {
        pending = undefined;
        const token = await loadToken();
        await preflight(token);
        instrumentPromise ??= readPilotInstrument(fetcher, config.ticket.contract, config.end);
        const instrument = await instrumentPromise;
        const { payload } = preparePilotOrder(config.ticket, instrument);
        const now = clock();
        assertWindow(now);
        const nonce = randomBytes(32).toString('hex');
        const expiresAt = Math.min(config.end, now + 60000);
        pending = { nonce, approvedAt: now, expiresAt, instrument, tokenDigest: digest(token) };
        return { nonce, payload, expiresAt, maxPremiumPaise: config.ticket.maxPremiumPaise };
      } finally { previewInProgress = false; }
    },
    async submit(nonce, confirmation) {
      const now = clock();
      assertWindow(now);
      const draft = pending;
      if (!draft || confirmation !== approvalText || nonce !== draft.nonce || now >= draft.expiresAt) {
        throw Error('PILOT_PREVIEW_REQUIRED');
      }
      pending = undefined;
      const token = await loadToken();
      if (digest(token) !== draft.tokenDigest) throw Error('PILOT_SESSION_CHANGED');
      const snapshot = await preflight(token);
      assertWindow(clock());
      return submitApprovedPilot({ enabled: true, approval: { ...draft, ticket: config.ticket },
        instrument: draft.instrument, snapshot, journal, fetcher, appId, accessToken: token, clock });
    }
  };
}

function previewHtml({ nonce, payload, expiresAt, maxPremiumPaise }) {
  const money = value => fmtMoney.format(value);
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Review one FYERS order</title><main><h1>Review one live order</h1><dl>' +
    `<dt>Contract</dt><dd>${payload.symbol}</dd><dt>Order</dt><dd>Buy limit, intraday, 1 lot (${payload.qty} units)</dd>` +
    `<dt>Limit per unit</dt><dd>${money(payload.limitPrice)}</dd>` +
    `<dt>Premium at limit</dt><dd>${money(payload.limitPrice * payload.qty)} before charges</dd>` +
    `<dt>Premium cap</dt><dd>${money(maxPremiumPaise / 100)} before charges</dd>` +
    `<dt>Requested stop / target offsets</dt><dd>${money(payload.stopLoss)} / ${money(payload.takeProfit)}</dd>` +
    `<dt>Approval expires</dt><dd>${fmtTime.format(expiresAt)} IST</dd></dl>` +
    '<p>This submits a real-money order using FYERS limit-order offsets, not verified actual-fill protection.</p>' +
    '<form action="/live/pilot/submit" method="post">' +
    `<input type="hidden" name="nonce" value="${nonce}">` +
    `<label>Type ${approvalText} <input name="confirmation" required autocomplete="off"></label> ` +
    '<button>Submit one live order</button></form><a href="/live">Back to FYERS live</a></main>';
}

module.exports = { createPilotApproval, previewHtml, readPilotInstrument };
