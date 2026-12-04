'use strict';
const { createServer } = require('node:http');
const { randomBytes, createCipheriv, createDecipheriv, createHash, timingSafeEqual } = require('node:crypto');
const { mkdir, writeFile, rename, rm, readFile, lstat } = require('node:fs/promises');
const { join, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { createLiveFyersAuth } = require('./live-fyers-auth.cjs');
const { verifyPilotProtection } = require('./live-fyers-pilot-check.cjs');
const { identifyPilotEntry, observePilotExits } = require('./live-fyers-pilot-linked-exits.cjs');
const { runOrderRehearsal } = require('./live-fyers-rehearsal-check.cjs');
const { createPilotApproval, previewHtml, readPilotInstrument } = require('./live-fyers-pilot-approval.cjs');

async function storeToken(directory, key, token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const temp = join(directory, '.token-' + randomBytes(16).toString('hex'));
  try {
    await writeFile(temp, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), { mode: 0o600, flag: 'wx', flush: true });
    await rename(temp, join(directory, 'fyers-live-token.enc'));
  } finally {
    await rm(temp, { force: true });
  }
}

async function readSavedToken(directory, key) {
  const data = await readFile(join(directory, 'fyers-live-token.enc'));
  if (data.length <= 28 || data.length > 16384) throw Error('INVALID_LIVE_TOKEN_FILE');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

function brokerFailure(status, code) {
  const details = 'HTTP ' + status + (Number.isSafeInteger(code) ? ', FYERS code ' + code : '');
  if (code === -8) return { error: 'SESSION EXPIRED (' + details + ')', reconnect: true };
  if ([-15, -16, -17].includes(code) || status === 401) {
    return { error: 'SESSION REJECTED (' + details + ')', reconnect: true };
  }
  if (status === 403) return { error: 'PERMISSION DENIED (' + details + ')' };
  if (status === 429 || [-360, -429].includes(code)) return { error: 'RATE LIMITED (' + details + ')' };
  return { error: 'FAILED (' + details + ')' };
}

async function checkBroker(token, appId, fetcher, includeTrades = false) {
  const reads = includeTrades ? ['orders', 'positions', 'tradebook'] : ['orders', 'positions'];
  const checks = await Promise.all(reads.map(async (name) => {
    try {
      const response = await fetcher('https://api-t1.fyers.in/api/v3/' + name, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: appId + ':' + token, Accept: 'application/json' }
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.s !== 'ok' || body.code !== 200)
        return [name, brokerFailure(response.status, body?.code)];
      if (name === 'orders') {
        const rows = body.orderBook;
        if (!Array.isArray(rows) || rows.some(row => ![1, 2, 4, 5, 6, 7].includes(row?.status)))
          return [name, { error: 'UNVERIFIED (unexpected FYERS order status or payload)' }];
        return [name, { rows, active: rows.filter(row => row.status === 4 || row.status === 6).length }];
      }
      if (name === 'tradebook') return [name, Array.isArray(body.tradeBook) ? { rows: body.tradeBook } :
        { error: 'UNVERIFIED (unexpected FYERS trade book payload)' }];
      const rows = body.netPositions;
      if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row?.netQty)))
        return [name, { error: 'UNVERIFIED (unexpected FYERS position payload)' }];
      return [name, { rows, active: rows.filter(row => row.netQty !== 0).length }];
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.cause?.code);
      return [name, { error: timedOut ? 'TIMEOUT (FYERS did not respond in time)' : 'FAILED (FYERS request unavailable)' }];
    }
  }));
  return Object.fromEntries(checks);
}

async function acceptDiagnostic(req, dir, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return [503, 'Diagnostic webhook is disabled.'];
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return [415, 'JSON required.'];
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2048) return [413, 'Diagnostic payload too large.'];
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return [400, 'Invalid diagnostic payload.']; }
  const hash = value => createHash('sha256').update(value).digest();
  if (typeof body?.secret !== 'string' || !timingSafeEqual(hash(body.secret), hash(secret)))
    return [401, 'Diagnostic authentication failed.'];
  if (body.kind !== 'LIVE_DELIVERY_TEST' || typeof body.id !== 'string' || !/^diagnostic-[a-zA-Z0-9-]{1,64}$/.test(body.id) ||
      Object.keys(body).some(key => !['kind', 'id', 'secret'].includes(key)))
    return [400, 'Diagnostic payload only; trading signals are not accepted.'];
  const temp = join(dir, '.diagnostic-' + randomBytes(16).toString('hex'));
  try {
    await writeFile(temp, JSON.stringify({ id: body.id, receivedAt: new Date().toISOString() }),
      { mode: 0o600, flag: 'wx', flush: true });
    await rename(temp, join(dir, 'tradingview-diagnostic.json'));
  } finally { await rm(temp, { force: true }); }
  return [202, 'Diagnostic received. Order submission disabled.'];
}

async function createService(env, { fetcher = fetch, clock = Date.now } = {}) {
  const dir = env.LIVE_FYERS_DATA_DIR || join(homedir(), '.fyers-live-private');
  const password = env.LIVE_OPERATOR_PASSWORD;
  if (!dir || !isAbsolute(dir) || !password || password.length < 24 ||
      !/^[0-9a-f]{64}$/i.test(env.LIVE_TOKEN_KEY ?? '')) throw Error('INVALID_LIVE_SERVICE_CONFIG');
  const key = Buffer.from(env.LIVE_TOKEN_KEY, 'hex');
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest('Basic ' + Buffer.from('operator:' + password).toString('base64'));
  const auth = createLiveFyersAuth({
    appId: env.LIVE_FYERS_APP_ID, secret: env.LIVE_FYERS_SECRET,
    redirectUrl: env.LIVE_FYERS_REDIRECT_URL, fetcher
  });
  const origin = new URL(env.LIVE_FYERS_REDIRECT_URL).origin;
  let brokerCheck;
  let brokerFillCheck;
  let fillInstrument;
  let orderRehearsal;
  const rehearse = () => {
    orderRehearsal ??= runOrderRehearsal(dir)
      .catch(() => ({ status: 'FAILED', checks: [], failedStep: 'PRIVATE_JOURNAL_CLEANUP' }))
      .finally(() => { orderRehearsal = undefined; });
    return orderRehearsal;
  };
  if (!env.LIVE_FYERS_DATA_DIR) await probeStorage(homedir());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const startupRehearsal = await rehearse();
  const readToken = () => readSavedToken(dir, key);
  const readAccount = token => checkBroker(token, env.LIVE_FYERS_APP_ID, fetcher);
  let pilot;
  let pilotMessage = 'Order submission disabled. Pilot approval: locked.';
  if (env.LIVE_FYERS_ONE_ORDER_PILOT === '1' && startupRehearsal.status === 'PASSED') {
    try {
      pilot = await createPilotApproval({ raw: env.LIVE_FYERS_PILOT_TICKET, dir, appId: env.LIVE_FYERS_APP_ID,
        fetcher, readToken, readAccount, clock });
      pilotMessage = 'Order submission requires one-time operator approval.';
    } catch { pilotMessage = 'Order submission disabled. Pilot approval: configuration not verified.'; }
  } else if (env.LIVE_FYERS_ONE_ORDER_PILOT === '1') pilotMessage = 'Order submission disabled. Startup rehearsal did not pass.';
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const finish = (code, message) => { res.statusCode = code; res.end(message); };
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === '/health' && req.method === 'GET') return finish(200, [
        'FYERS live connection service. Read-only connection and diagnostic webhook ready.',
        'FYERS access diagnostics ready.',
        'Startup order rehearsal: ' + startupRehearsal.status + ' (' + startupRehearsal.checks.length + ' checks passed; zero broker requests).',
        pilotMessage
      ].join('\n'));
      if (url.pathname === '/live/tradingview/diagnostic' && req.method === 'POST') {
        try { return finish(...await acceptDiagnostic(req, dir, env.LIVE_TRADINGVIEW_TEST_SECRET)); }
        catch { return finish(503, 'Diagnostic could not be stored.'); }
      }
      if (!timingSafeEqual(digest(req.headers.authorization || ''), expected)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="FYERS Live"');
        return finish(401, 'Operator sign-in required.');
      }
      if (url.pathname === '/live/tradingview/receipt' && req.method === 'GET') {
        try { return finish(200, await readFile(join(dir, 'tradingview-diagnostic.json'), 'utf8')); }
        catch (error) {
          if (error.code === 'ENOENT') return finish(404, 'No diagnostic alert received yet.');
          throw error;
        }
      }
      if (url.pathname === '/live/rehearsal/check' && req.method === 'POST') {
        if (req.headers.origin !== origin) return finish(403, 'Origin rejected.');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const result = await rehearse();
        return finish(result.status === 'PASSED' ? 200 : 503, JSON.stringify({ ...result, synthetic: true,
          brokerRequests: 0, orderSubmission: false }, null, 2));
      }
      if (['/live/pilot/preview', '/live/pilot/submit'].includes(url.pathname) && req.method === 'POST') {
        if (req.headers.origin !== origin) return finish(403, 'Origin rejected.');
        if (!pilot) return finish(403, pilotMessage);
        try {
          if (url.pathname.endsWith('/preview')) {
            const html = previewHtml(await pilot.preview());
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; form-action 'self'");
            return finish(200, html);
          }
          if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
            return finish(415, 'Form data required.');
          }
          let size = 0;
          const chunks = [];
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 512) return finish(413, 'Form too large.');
            chunks.push(chunk);
          }
          const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          if (params.size !== 2 || params.getAll('nonce').length !== 1 || params.getAll('confirmation').length !== 1) {
            return finish(400, 'Invalid approval form.');
          }
          const result = await pilot.submit(params.get('nonce'), params.get('confirmation'));
          return finish(result.acknowledged ? 202 : 409, [
            result.acknowledged ? 'FYERS acknowledged order ' + result.order.brokerId : 'FYERS acknowledgement unavailable.',
            'Check FYERS directly. Fill and broker-side protection are not verified. Do not retry.',
            'Pilot order tag: ' + result.order.intent.brokerTag
          ].join('\n'));
        } catch (error) {
          const reason = /^(?:PILOT_[A-Z_]+|INVALID_PILOT_[A-Z_]+|DUPLICATE_ORDER_INTENT|BROKER_SNAPSHOT_STALE)$/.test(error?.message)
            ? error.message : 'PILOT_CHECK_UNAVAILABLE';
          return finish(409, reason + '\nCheck the pilot status and FYERS before any further action.');
        }
      }
      if (url.pathname === '/live/pilot/status' && req.method === 'GET') {
        if (!pilot) return finish(200, pilotMessage);
        const attempt = pilot.state();
        return finish(200, attempt ? [
          'Pilot status: ' + attempt.status,
          'Order tag: ' + attempt.intent.brokerTag,
          'Broker order ID: ' + (attempt.brokerId ?? 'unconfirmed'),
          'Read the fill and protection directly in FYERS. No second pilot order is allowed.'
        ].join('\n') : 'No pilot attempt recorded.');
      }
      if (['/live/fyers/check', '/live/fyers/pilot-check', '/live/fyers/pilot-exits'].includes(url.pathname) && req.method === 'POST') {
        if (req.headers.origin !== origin) return finish(403, 'Origin rejected.');
        const stopCheck = url.pathname.endsWith('/pilot-check');
        const fillCheck = url.pathname.endsWith('/pilot-exits');
        let params;
        if (stopCheck || fillCheck) {
          if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
            return finish(415, 'Form data required.');
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 2048) return finish(413, 'Form too large.');
            chunks.push(chunk);
          }
          params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          if (stopCheck && (params.getAll('entryId').length !== 1 || params.getAll('stopId').length !== 1))
            return finish(400, 'One entry ID and one stop ID are required.');
          if (fillCheck && (params.size !== 1 || !/^\d{6,32}$/.test(params.get('entryId') ?? '')))
            return finish(400, 'One valid entry order ID is required.');
        }
        let result;
        try {
          if (fillCheck) {
            brokerFillCheck ??= readToken().then(token => checkBroker(token, env.LIVE_FYERS_APP_ID, fetcher, true))
              .finally(() => { brokerFillCheck = undefined; });
            result = await brokerFillCheck;
          } else {
            brokerCheck ??= readToken().then(readAccount).finally(() => { brokerCheck = undefined; });
            result = await brokerCheck;
          }
        }
        catch { return finish(409, 'Saved session unavailable. Return to /live and click Connect FYERS. No order was submitted.'); }
        const { orders, positions, tradebook } = result;
        const verified = !orders.error && !positions.error && !tradebook?.error;
        const reconnect = orders.reconnect || positions.reconnect || tradebook?.reconnect;
        // A 502 from the app can be replaced by the edge's generic gateway page.
        const checkStatus = verified ? 200 : reconnect ? 409 : 424;
        const accountLines = [
          'Orders: ' + (orders.error || 'OK (' + orders.active + ' pending or in transit)'),
          'Positions: ' + (positions.error || 'OK (' + positions.active + ' open)')
        ];
        const nextStep = reconnect ? 'Return to /live and click Connect FYERS, then run Check FYERS access again.' :
          'FYERS access not verified. Leave the pilot locked.';
        if (fillCheck) {
          const readonly = 'Read-only snapshots. No order was submitted or modified.';
          if (!verified) return finish(checkStatus, [...accountLines, 'Trade book: ' + (tradebook.error || 'OK'),
            'Linked exits: UNVERIFIED', nextStep, readonly].join('\n'));
          const entryId = params.get('entryId');
          const entry = identifyPilotEntry(orders.rows, entryId);
          if (!entry) return finish(409, 'ENTRY_NOT_MATCHED\n' + readonly);
          const now = clock();
          if (fillInstrument?.symbol !== entry.symbol || fillInstrument.expiresAt <= now) {
            const lookup = { symbol: entry.symbol, expiresAt: now + 5 * 60000 };
            lookup.promise = readPilotInstrument(fetcher, entry.symbol, now).catch(() => {
              if (fillInstrument === lookup) fillInstrument = undefined;
              return undefined;
            });
            fillInstrument = lookup;
          }
          const instrument = await fillInstrument.promise;
          if (!instrument) return finish(424, 'Instrument verification unavailable. Linked exits unverified.\n' + readonly);
          const observed = observePilotExits({ orders: orders.rows, positions: positions.rows,
            tradeBook: tradebook.rows, entryId, instrument });
          const matched = observed.status === 'MATCHING_LINKED_EXITS_OBSERVED';
          const money = paise => (paise / 100).toFixed(2);
          return finish(matched ? 200 : 409, [
            'Linked exits: ' + (matched ? 'Matching stop and target observed' : 'UNVERIFIED'),
            'Result: ' + observed.status,
            ...(observed.stopTriggerPaise === undefined ? [] : [
              'Filled quantity: ' + observed.quantity + ' at INR ' + money(observed.averageFillPaise),
              'Expected stop trigger: INR ' + money(observed.stopTriggerPaise),
              'Expected target: INR ' + money(observed.targetPaise)
            ]),
            readonly + ' This does not prove later execution or that one exit will cancel the other.'
          ].join('\n'));
        }
        if (stopCheck) {
          if (!verified) return finish(checkStatus, [...accountLines, 'Stop protection: UNVERIFIED', nextStep,
            'Read-only check. No order was submitted.'].join('\n'));
          const verdict = verifyPilotProtection(orders.rows, positions.rows, params.get('entryId'), params.get('stopId'));
          return finish(verdict === 'MATCHING_STOP_OBSERVED' ? 200 : 409,
            verdict + '\nRead-only snapshots, not a fill or outage guarantee. Order submission disabled.');
        }
        return finish(checkStatus, [
          ...accountLines,
          'Account observation: ' + (!verified ? 'UNVERIFIED' : orders.active || positions.active ? 'ACTIVITY PRESENT' : 'FLAT; NO WORKING ORDERS'),
          ...(!verified ? [nextStep] : []),
          'This check does not confirm stop protection or authorize entries.',
          'Read-only check. No order was submitted.'
        ].join('\n'));
      }
      if (url.pathname === '/live/fyers/connect' && req.method === 'POST') {
        if (req.headers.origin !== origin) return finish(403, 'Origin rejected.');
        const session = randomBytes(32).toString('hex');
        res.setHeader('Set-Cookie', `__Host-live-fyers=${session}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300`);
        res.setHeader('Location', auth.begin(session));
        return finish(303, 'Continue to FYERS.');
      }
      if (url.pathname === '/live/fyers/callback' && req.method === 'GET') {
        const session = /(?:^|;\s*)__Host-live-fyers=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
        const { accessToken } = await auth.exchange(session, url.searchParams.get('state'), url.searchParams.get('auth_code'));
        await storeToken(dir, key, accessToken);
        res.setHeader('Set-Cookie', '__Host-live-fyers=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
        return finish(200, 'Live FYERS token saved. No order was submitted.');
      }
      if (url.pathname === '/live' && req.method === 'GET') {
        res.setHeader('Referrer-Policy', 'same-origin');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://api-t1.fyers.in");
        const pilotControls = pilot ? '<form action="/live/pilot/preview" method="post"><button>Review one live order</button></form>' +
          '<a href="/live/pilot/status">Pilot order status</a>' : '<p>Locked</p>';
        return finish(200, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FYERS Live Connection</title><h1>FYERS Live Connection</h1>' +
          '<p>' + pilotMessage + '</p><form action="/live/fyers/connect" method="post"><button>Connect FYERS</button></form>' +
          '<form action="/live/fyers/check" method="post"><button>Check FYERS access</button></form>' +
          '<h2>Order rehearsal</h2><form action="/live/rehearsal/check" method="post"><button>Run simulated order check</button></form>' +
          '<h2>One-order pilot</h2>' + pilotControls +
          '<h2>Fill and linked exits</h2><form action="/live/fyers/pilot-exits" method="post"><label>Entry order ID <input name="entryId" inputmode="numeric" required></label> ' +
          '<button>Check fill, stop and target</button></form>' +
          '<h2>Pilot stop check</h2><form action="/live/fyers/pilot-check" method="post"><label>Entry order ID <input name="entryId" inputmode="numeric" required></label> ' +
          '<label>Stop order ID <input name="stopId" inputmode="numeric" required></label> <button>Verify broker stop</button></form>');
      }
      return finish(404, 'Not found.');
    } catch {
      return finish(400, 'Connection could not be completed. Start a new sign-in.');
    }
  });
  if (pilot) server.once('close', pilot.close);
  return server;
}

async function probeStorage(home) {
  if (!isAbsolute(home) || home === '/' || home === '/tmp' || home.startsWith('/tmp/')) throw Error('INVALID_LIVE_HOME');
  const dir = join(home, '.fyers-live-private');
  await mkdir(dir, { mode: 0o700, recursive: true });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw Error('UNSAFE_LIVE_STORAGE');
  const marker = join(dir, 'storage-probe');
  try { await writeFile(marker, randomBytes(16).toString('hex'), { flag: 'wx', mode: 0o600, flush: true }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const value = await readFile(marker, 'utf8');
  if (!/^[a-f0-9]{32}$/.test(value)) throw Error('INVALID_STORAGE_MARKER');
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

if (require.main === module) {
  const randomBoot = randomBytes(8).toString('hex');
  const listen = server => server.listen(Number(process.env.PORT || 3000), '0.0.0.0');
  if (!process.env.LIVE_FYERS_APP_ID) {
    probeStorage(homedir()).then(marker => listen(createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.statusCode = req.method === 'GET' && req.url === '/health' ? 200 : 503;
      res.end(res.statusCode === 200 ? JSON.stringify({ orderSubmission: false, storageMarker: marker, boot: randomBoot, privateStorageDefault: true }) : 'Live FYERS is not configured.');
    }))).catch(() => { console.error('Live storage probe failed.'); process.exitCode = 1; });
  } else createService(process.env).then(listen).catch(() => {
    console.error('Live FYERS service could not start. Check private configuration.');
    process.exitCode = 1;
  });
}

module.exports = { createService };
