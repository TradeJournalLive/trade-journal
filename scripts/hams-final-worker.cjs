/* Independent PAPER worker: market-data endpoints only; never imports an order API. */
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), Module = require('node:module');
const ts = require('typescript');
require('@next/env').loadEnvConfig(process.cwd(), false);
const { createClient } = require('@supabase/supabase-js');
const { parse } = require('csv-parse/sync');
const { fyersDataSocket } = require('fyers-api-v3');
const { readDepth } = require('./nifty-depth.cjs');
const { HamsJournal, selectSnapshot, flushHamsRecords, reconcileHamsPublish, digest, matchesHamsLedgerRecord,
  HAMS_OWNERSHIP_DEADLINE_MS, shouldProbeHamsOwnership, confirmedPendingHamsLease } = require('./hams-journal.cjs');
const { hamsPublicView } = require('./hams-public-view.cjs');
const { createWorkerDiagnostics } = require('./worker-diagnostics.cjs');
const { incidentReport, observedRequest, flushIncidentReports } = require('./paper-incident-report.cjs');
const { paperFyersConnection } = require('./paper-fyers-connection.cjs');
const { createQuoteSender } = require('./rsi-quote-relay.cjs');
function loadAlgo(name) {
  const file=path.resolve(__dirname,`../app/lib/algo/${name}.ts`),copy=new Module(file,module);
  copy.require=id=>id.startsWith('./')?loadAlgo(id.slice(2)):require(id);
  copy._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
  return copy.exports;
}
const { emptyHamsState, setHamsEnabled, enterHams, markHams, hamsContract, hamsFinalRules } = loadAlgo('hamsFinalPaper');
const { loadHamsRecords, hamsRecoveryView } = loadAlgo('hamsHistory');
const { initializeHamsLimits, receiveHamsLimit, markHamsLimit, emergencyHamsLimit, project } = loadAlgo('hamsLimitAdapter');
const { applyReconstruction } = loadAlgo('paperReconciliation');
const { canArmNifty } = loadAlgo('niftyLimitPaper');
const { niftyFreshSessionAt, startNiftyLossCycle, niftyPaperStatus } = loadAlgo('niftyLossCycle');
const TABLE = 'tradingview_signal_events', STRATEGY = '__hams_final_worker__', INDEX = 'NSE:NIFTY50-INDEX';
const root = path.resolve('.paper-worker'), directory = path.join(root, 'hams-final');
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const env = process.env, hash = s => crypto.createHash('sha256').update(s).digest('hex');
if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY || !config.webhookSecret) throw new Error('MISSING_PRIVATE_CONFIGURATION');
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (url, init) => observedFetch('supabase.http',url, { ...init, signal: AbortSignal.timeout(8000) }) } });
const owner = hash(config.webhookSecret), workerId = crypto.randomUUID(), checkpoint = path.join(directory, 'checkpoint.json');
const now = () => new Date().toISOString();
const day = at => new Date(Date.parse(at) + 330*60000).toISOString().slice(0,10);
let state = emptyHamsState(), decisions = [], pending = null, connection, socket, master = [], spot = null;
const INDIA_VIX = 'NSE:INDIAVIX-INDEX';
let indiaVix, activeLtp;
let lease, ack = 0, status = 'STARTING', feedAt = null, mark = null, stopped = false, busy = false, publishing = false, pollAfter;
let journal, initialized = false, claimed = false, incidents = [], lastControl = null, flushing = false, revision = 0;
let diagnosticsTimer, lastPollStartedAt=null, lastPollFinishedAt=null, lastRefreshStartedAt=null,lastRefreshFinishedAt=null;
let refreshing=false,publishRetryAt=0,publishFailures=0;
let pendingLeaseWrite;
const persistedIncidents=new Set();
const diagnostics=createWorkerDiagnostics({
  storagePath:directory,
  emit:value=>{if(['TASK_FAILED','ERROR','STOP_REQUESTED','OWNERSHIP_EXECUTION_PAUSED'].includes(value.type))console.error(JSON.stringify(value));fs.appendFileSync(path.join(directory,`${day(now())}-diagnostics.jsonl`),JSON.stringify(value)+'\n',{mode:0o600});},
  secrets:()=>[config.webhookSecret,env.SUPABASE_SERVICE_ROLE_KEY,env.ALGO_CONNECTION_ENCRYPTION_KEY,env.PAPER_WORKER_ACCESS_KEY,connection?.accessToken,connection?.appId],
  context:()=>({workerId,pid:process.pid,status,revision,leaseAgeMs:ack?Date.now()-ack:null,feedAgeMs:feedAt?Date.now()-Date.parse(feedAt):null,openPosition:Boolean(state.position),reviewRequired:incidents.some(i=>!i.acknowledgedAt),publishFailures,refreshing})
});
async function observedFetch(operation,url,init){return observedRequest(diagnostics,operation.startsWith('supabase')?'SUPABASE':'FYERS',operation,url,init);}
const storageError=(message,cause)=>new Error(message,{cause:cause||new Error('Missing expected storage acknowledgement')});
function stopWorker(operation,error,nextStatus){diagnostics.stop(operation,error);status=nextStatus;stopped=true;}
function retryPublish(error){publishFailures++;publishRetryAt=Date.now()+Math.min(5000,500*2**Math.min(publishFailures-1,4));status='STORAGE_RETRY';diagnostics.failure('snapshot.retry',error);}
const quotes = new Map(), depths = new Map(), processed = new Set();
let publishRsiQuotes,lastRsiAttempt=0,lastRsiWarning=-Infinity;
function warnRsiRelay(code) {
  const at=Date.now();
  if(at-lastRsiWarning<60000)return;
  lastRsiWarning=at;
  console.warn(JSON.stringify({event:'RSI_QUOTE_RELAY',code}));
}
if(env.RSI_QUOTE_RELAY_SECRET||env.RSI_QUOTE_RELAY_ORIGIN){
  try {
    const origin='https://nodejs-1686001-6816137.cloudwaysnodeapps.com';
    if(env.RSI_QUOTE_RELAY_ORIGIN&&env.RSI_QUOTE_RELAY_ORIGIN!==origin)
      throw Error('UNAPPROVED_RSI_QUOTE_DESTINATION');
    publishRsiQuotes=createQuoteSender({origin,secret:env.RSI_QUOTE_RELAY_SECRET,onError:warnRsiRelay});
  } catch {warnRsiRelay('CONFIGURATION_INVALID');}
}
function forwardRsiQuotes() {
  if(!publishRsiQuotes||!spot)return;
  const received=Date.now();
  if(received-lastRsiAttempt<250||spot.at>received||received-spot.at>5000)return;
  lastRsiAttempt=received;
  try{
    const chain=[];
    for(const c of master){
      const q=quotes.get(c.id),quoteAt=Date.parse(q?.at);
      if(!(quoteAt<=received&&received-quoteAt<=5000))continue;
      const d=depths.get(c.id),depthAt=Date.parse(d?.depthAt);
      const synced=depthAt<=received&&received-depthAt<=5000&&d.asks[0]?.price===q.ask&&d.bids[0]?.price===q.bid;
      chain.push({...c,...q,...(synced?{asks:d.asks,bids:d.bids,depthAt:d.depthAt}:{})});
    }
    publishRsiQuotes({at:new Date(received).toISOString(),indexAt:new Date(spot.at).toISOString(),spot:spot.price,chain});
  }catch{warnRsiRelay('SNAPSHOT_PREPARATION_FAILED');}
}
function audit(type, value) { fs.appendFileSync(path.join(directory, `${day(now())}.jsonl`), JSON.stringify({ at: now(), type, value })+'\n', { mode: 0o600 }); }
function save() {
  if (!initialized || !claimed) return;
  const committed = diagnostics.sync('journal.save',()=>journal.save({ owner, state, decisions, incidents, lastControl, pending, pollAfter }));
  revision = committed.revision;
}
function owned() { return !stopped && Date.now()-ack < HAMS_OWNERSHIP_DEADLINE_MS; }
function reviewRequired() { return incidents.some(i => !i.acknowledgedAt); }
function executionAllowed() { return owned() && !reviewRequired(); }
function guardOwnershipPause(){
  if(stopped||!claimed||!initialized||!state.position||owned()||reviewRequired())return;
  const at=now(),id=`ownership-gap:${hash(state.position.signalId+state.position.openedAt)}`;
  if(!incidents.some(i=>i.id===id&&!i.acknowledgedAt))incidents.push({id,signalId:state.position.signalId,at,status:'OPEN_POSITION_REQUIRES_REVIEW',position:structuredClone(state.position),reason:'Verified ownership expired while a position was open. No exit is assumed during the execution pause; review is required.'});
  const incident=incidents.find(i=>i.id===id&&!i.acknowledgedAt);if(incident){incident.diagnostic=diagnostics.incident();incident.report=incidentReport('hams',incident);}
  state.status='RECOVERY_REVIEW_REQUIRED';diagnostics.write('OWNERSHIP_EXECUTION_PAUSED',{incidentAt:at,providerFault:'UNCONFIRMED'});save();
}
function decide(signal, result) {
  if (result !== 'LOADING_COMPLETED_3M_OPTION_CANDLE') {
    const key = `${signal.strategyId}:${signal.id}`;
    if (!state.seen.includes(key)) state.seen.push(key);
  }
  const value = { id: signal.id, receivedAt: signal.receivedAt, decidedAt: now(), status: result };
  const i = decisions.findIndex(d => d.id === signal.id);
  if (i < 0) decisions.push(value); else decisions[i] = value;
  audit('DECISION', value); save();
}
function decrypt(sealed, prefix) {
  const b = Buffer.from(sealed, 'base64url'), key = crypto.createHash('sha256').update(`${prefix}:${env.ALGO_CONNECTION_ENCRYPTION_KEY || env.SUPABASE_SERVICE_ROLE_KEY}`).digest();
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0,12)); cipher.setAuthTag(b.subarray(12,28));
  return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString('utf8');
}
async function one(strategy, secret, id) {
  const r = await db.from(TABLE).select('raw_payload').eq('strategy_id', strategy).eq('secret_hash', secret).eq('signal_id', id).maybeSingle();
  if (r.error) throw storageError('ACCOUNT_STORAGE_UNAVAILABLE',r.error); return r.data?.raw_payload;
}
async function credentials() {
  const shared = await paperFyersConnection(env, config.webhookSecret,(url,init)=>observedRequest(diagnostics,'VERCEL_PANEL','panel.credentials.http',url,init));
  if (shared) return shared;
  // Follow the immutable webhook ownership claim, never choose another account by app ID.
  const key = crypto.createHash('sha256').update(`account:${env.ALGO_CONNECTION_ENCRYPTION_KEY || env.SUPABASE_SERVICE_ROLE_KEY}`).digest();
  const internal = v => crypto.createHmac('sha256', key).update(v).digest('hex');
  const claim = await one('__account_connections__', internal(`claim:webhook:${config.webhookSecret}`), 'webhook');
  if (!claim?.user) throw new Error('LINK_WEBHOOK_TO_ACCOUNT_FIRST');
  const account = internal(`account:${claim.user}`);
  const webhook = await one('__account_connections__', account, 'webhook');
  if (!webhook?.sealed || decrypt(webhook.sealed, 'account') !== config.webhookSecret) throw new Error('WEBHOOK_OWNER_MISMATCH');
  const binding = await one('__account_connections__', account, 'fyers');
  if (!binding?.sealed) throw new Error('CONNECT_FYERS_FOR_THIS_ACCOUNT');
  const device = decrypt(binding.sealed, 'account');
  const fyers = await one('__fyers_connection__', hash(device), 'credentials');
  const value = fyers?.sealed ? JSON.parse(decrypt(fyers.sealed, 'fyers')) : null;
  if (!value?.accessToken || !value.appId) throw new Error('FYERS_LOGIN_REQUIRED');
  return value;
}
async function api(endpoint) {
  if (!/^(data\/history\?|data\/options-chain-v3\?|data\/quotes\?)/.test(endpoint)) throw new Error('READ_ONLY_ENDPOINT_REQUIRED');
  const response = await observedFetch('fyers.http',`https://api-t1.fyers.in/${endpoint}`, { headers: { Authorization: `${connection.appId}:${connection.accessToken}` }, signal: AbortSignal.timeout(10000) });
  const body = await response.json(); if (!response.ok || body.s !== 'ok') throw storageError('FYERS_DATA_UNAVAILABLE',Object.assign(new Error('FYERS rejected data request'),{code:body.code??response.status})); return body;
}
function row(id, at, raw, strategy = STRATEGY) {
  return { secret_hash: owner, strategy_id: strategy, signal_id: id, symbol: 'NIFTY', action: 'EXIT', received_at: at, signal_timestamp: at, status: 'VALIDATED', accepted: false, execution_mode: 'PAPER', stage: 'SIGNAL_RECEIVED', signal: {id,strategyId:strategy,symbol:'NSE:NIFTY',action:'EXIT',timestamp:at,metadata:{internal:true}}, decision: {}, raw_payload: raw };
}
function readOwnershipRow(){
  return db.from(TABLE).select('received_at,worker_id:raw_payload->>workerId').eq('secret_hash',owner).eq('strategy_id',STRATEGY).eq('signal_id','state').maybeSingle();
}
function acceptLease(value){
  const time=Date.parse(value);
  if(time>=ack){lease=value;ack=time;}
}
function probePendingOwnership(){
  const attempt=pendingLeaseWrite;
  if(stopped||!state.position||reviewRequired()||!shouldProbeHamsOwnership(attempt,ack,Date.now()))return;
  attempt.probed=true;
  void diagnostics.run('ownership.readback',async()=>{
    const result=await readOwnershipRow();
    if(stopped||pendingLeaseWrite!==attempt)return;
    if(result.error)throw storageError('HAMS_OWNERSHIP_READBACK_UNAVAILABLE',result.error);
    const value=confirmedPendingHamsLease(result,workerId,attempt.at,ack,Date.now());
    if(!value)return;
    acceptLease(value);
    diagnostics.write('OWNERSHIP_CONFIRMED_BY_READBACK',{snapshotAt:attempt.at});
  }).catch(()=>{/* Normal publish reconciliation and the original ownership deadline still apply. */});
}
async function publish() {
  if (publishing || stopped) return;
  publishing = true;
  try {
    initializeLossCycle();
    save();
    const at = now(), snapshot = { ...journal.read(), workerId, feedAt, mark, workerStatus: reviewRequired() ? 'RECOVERY_REVIEW_REQUIRED' : status };
    const dashboard=state.rulesV2?niftyPaperStatus(state.rulesV2,snapshot.workerStatus,feedAt,reviewRequired(),state.trades,incidents.flatMap(i=>i.position?[i.position]:[])):null;
    if(dashboard?.position && activeLtp?.contract===dashboard.position.contract &&
        Date.now()-activeLtp.at>=0 && Date.now()-activeLtp.at<=5000){
      dashboard.position.ltp=activeLtp.value;
      dashboard.position.ltpAt=new Date(activeLtp.at).toISOString();
    }
    pendingLeaseWrite={at,probed:false};
    let r;try{r=await db.from(TABLE).update(row('state',at,{...snapshot,publicView:hamsPublicView(snapshot),dashboard})).eq('secret_hash',owner).eq('strategy_id',STRATEGY).eq('signal_id','state').eq('received_at',lease).eq('raw_payload->>workerId',workerId).select('id');}
    catch(error){r={error};}
    const confirmed=await reconcileHamsPublish(r,readOwnershipRow,workerId,at);
    acceptLease(confirmed.lease);
    if(!confirmed.committed){retryPublish(storageError('HAMS_WRITE_UNCONFIRMED',r.error));save();return;}
    publishFailures=0;publishRetryAt=0;if(status==='STORAGE_RETRY'&&socket?.isConnected())status='READY';save();
  } catch(error){
    if(error.code==='HAMS_STORAGE_RETRY'){retryPublish(error);return;}
    throw error;
  } finally { pendingLeaseWrite=undefined;publishing = false; }
}
async function refreshConnection(){
  lastRefreshStartedAt=now();const finish=diagnostics.begin('credentials.refresh');let refreshError;
  try{
    const updated=await credentials();if(updated.accessToken!==connection.accessToken)throw new Error('FYERS_SESSION_CHANGED_RESTART');
    const chain=await api(`data/options-chain-v3?symbol=${encodeURIComponent(INDEX)}&strikecount=12`);
    if(stopped)return;
    const ids=(chain.data?.optionsChain||[]).filter(r=>['CE','PE'].includes(r.option_type)).map(r=>r.symbol);
    if(state.position)ids.push(state.position.contract.id);
    if(socket.isConnected()&&ids.length){socket.subscribe([...new Set(ids)]);socket.subscribe([...new Set(ids)],true);}
    if(socket.isConnected()&&!publishFailures)status='READY';
  }catch(error){refreshError=error;if(error.message==='FYERS_SESSION_CHANGED_RESTART')throw error;if(!stopped)status='CREDENTIAL_OR_SUBSCRIPTION_REFRESH_RETRY';}
  finally{lastRefreshFinishedAt=now();finish(refreshError);}
}
function startRefresh(){
  if(refreshing||stopped)return;refreshing=true;
  void refreshConnection().catch(error=>stopWorker('credentials.refresh',error,'FYERS_SESSION_CHANGED_RESTART')).finally(()=>{refreshing=false;});
}
async function flushLedger() {
  if (flushing || !claimed || stopped) return;
  flushing = true;
  try {
    await flushIncidentReports(db,owner,'hams',incidents,persistedIncidents);
    await flushHamsRecords(journal, async records => {
      const rows = records.map(r => row(`ledger:${r.id}`, r.record.at, { record:r.record, recordHash:digest(r.record) }));
      const result = await db.from(TABLE).upsert(rows,{onConflict:'secret_hash,strategy_id,signal_id',ignoreDuplicates:true});
      if(result.error)throw storageError('HAMS_LEDGER_STORAGE_UNAVAILABLE',result.error);
      const check = await db.from(TABLE).select('signal_id,raw_payload').eq('secret_hash',owner).eq('strategy_id',STRATEGY).in('signal_id',rows.map(r=>r.signal_id));
      if(check.error || check.data?.length!==rows.length)throw storageError('HAMS_LEDGER_ACK_UNAVAILABLE',check.error);
      for(const r of rows)if(!matchesHamsLedgerRecord(check.data.find(v=>v.signal_id===r.signal_id)?.raw_payload,r.raw_payload.record))throw Error('HAMS_LEDGER_CONFLICT');
    });
    if(status==='HAMS_LEDGER_SYNC_RETRY'&&socket?.isConnected()&&!publishFailures)status='READY';
  } finally { flushing = false; }
}
function contractQuotes(at) {
  const setup=state.rulesV2?.setup;
  const required=new Set([state.position?.contract.id,setup?.attempt?.contractId,setup?.prepared?.contractId].filter(Boolean));
  const expiry=master.filter(c=>c.expiry>=day(at)).map(c=>c.expiry).sort()[0];
  const relevant=state.rulesV2&&spot?master.filter(c=>(c.expiry===expiry&&Math.abs(c.strike-spot.price)<=700)||required.has(c.id)):master;
  return relevant.map(c => {
    const q = quotes.get(c.id), d = depths.get(c.id);
    if (!q) return { ...c, at:'',bid:0,ask:0,bidSize:0,askSize:0 };
    const sync = d && Date.parse(at)-Date.parse(q.at) <= 5000 && Date.parse(at)-Date.parse(d.depthAt) <= 5000 && d.asks[0].price === q.ask && d.bids[0].price === q.bid;
    return { ...c, ...q, ...(sync ? { asks:d.asks,bids:d.bids,depthAt:d.depthAt } : {}) };
  });
}
function onMessage(message) {
  try {
    for (const r of Array.isArray(message) ? message : [message]) {
      if (!r?.symbol) continue;
      if (r.symbol === INDIA_VIX) {
        const t=Number(r.exch_feed_time)*1000,value=Number(r.ltp),age=Date.now()-t;
        if(r.type!=='dp'&&Number.isFinite(t)&&age>=0&&age<=60000&&Number.isFinite(value)&&value>0&&(!indiaVix||t>=Date.parse(indiaVix.at)))
          indiaVix={value,at:new Date(t).toISOString()};
        continue;
      }
      const at = now();
      if (r.type === 'dp') { const d = readDepth(r,at); if (d) depths.set(r.symbol,d); }
      else {
        const t = Number(r.exch_feed_time)*1000;
        if (!Number.isFinite(t) || Date.now()-t < 0 || Date.now()-t > 5000) continue;
        const ltp=Number(r.ltp);
        if(r.symbol===state.position?.contract.id&&Number.isFinite(ltp)&&ltp>0&&
            (activeLtp?.contract!==r.symbol||t>=activeLtp.at))activeLtp={contract:r.symbol,value:ltp,at:t};
        if (r.symbol === INDEX && Number(r.ltp)>0) spot = { price:Number(r.ltp),at:t };
        else if (Number(r.bid_price)>0 && Number(r.ask_price)>=Number(r.bid_price)) quotes.set(r.symbol,{ at:new Date(t).toISOString(),bid:Number(r.bid_price),ask:Number(r.ask_price),bidSize:Number(r.bid_size),askSize:Number(r.ask_size) });
      }
      if (spot && Date.now()-spot.at <= 5000) feedAt = new Date(spot.at).toISOString();
      forwardRsiQuotes();
      guardOwnershipPause();
      if (!executionAllowed()) continue;
      if (!state.rulesV2 && state.position && r.symbol === state.position.contract.id) {
        const q = contractQuotes(at).find(c => c.id === r.symbol);
        if (q) {
          const before = state.trades.length;
          // Receipt-time depth can update within an exchange second; persist both sources.
          if (q.depthAt) q.at = new Date(Math.max(Date.parse(q.at),Date.parse(q.depthAt))).toISOString();
          state = markHams(state,q,at); mark = q.bid;
          if (state.trades.length !== before) { save(); audit('TRADE',state.trades.at(-1)); }
        }
      }
      const setup=state.rulesV2?.setup;
      if(!state.rulesV2||r.symbol===INDEX||r.symbol===state.position?.contract.id||r.symbol===setup?.attempt?.contractId||r.symbol===setup?.prepared?.contractId)tryEntry();
    }
  } catch(error) { stopWorker('feed.processing',error,'PROCESSING_ERROR'); }
}
function initializeLossCycle() {
  if(!state.rulesV2||reviewRequired())return;
  state.rulesV2.lossCycleFrom ??= niftyFreshSessionAt;
  startNiftyLossCycle(state.rulesV2,now());
  state.nextLots=state.rulesV2.nextLots;
  state.balance=state.rulesV2.balance;
}
function tryEntry() {
  if(state.rulesV2){
    if(!executionAllowed()||!spot||(!state.rulesV2.emergency?.pending&&Date.now()-spot.at>5000))return;
    initializeLossCycle();
    const at=now(),before=state.position,closed=state.trades.length;
    state=markHamsLimit(state,{at,spot:spot.price,chain:state.position||state.rulesV2.setup?contractQuotes(at):[],indiaVix});
    decisions=state.rulesV2.decisions;
    mark=state.rulesV2.mark;
    if(state.trades.length!==closed){save();audit('TRADE',state.trades.at(-1));}
    if(!before&&state.position){save();audit('ENTRY',state.position);}
    return;
  }
  if (!pending?.candle || !executionAllowed() || state.position) return;
  const at = now();
  if (!spot || Date.now()-spot.at > 5000) return;
  const chain = contractQuotes(at), selected = chain.find(q => q.id === pending.candle.contractId);
  if (!selected || !selected.at || Date.now()-Date.parse(selected.at)>5000) return;
  pending.initialAsk ??= selected.ask; pending.attemptAt ??= Date.now();
  if (selected.ask > pending.initialAsk+4) { decide(pending.signal,'ENTRY_PRICE_EXCEEDED_INITIAL_ASK_PLUS_4'); pending=null; save(); return; }
  const bounded = chain.map(q=>q.id===selected.id && q.asks ? {...q,asks:q.asks.filter(l=>l.price<=pending.initialAsk+4)} : q);
  const next = enterHams(state,pending.signal,{at,spot:pending.spot,chain:bounded,candle:pending.candle});
  if (next.status === 'INSUFFICIENT_OBSERVED_ASK_DEPTH' && Date.now()-pending.attemptAt<1500) return;
  const entered = !state.position && next.position;
  state=next; decide(pending.signal,state.status); pending=null; save();
  if(entered)audit('ENTRY',state.position);
}
async function prepare(signal) {
  const { recoverForFreshSignal } = require('./hams-independent-recovery.cjs');
  if(signal.symbol==='NSE:NIFTY' && signal.timeframe==='3' && ['BUY','SELL'].includes(signal.action) && reviewRequired() && owned() && spot && Date.now()-spot.at<=5000) {
    const recovered=recoverForFreshSignal({state,decisions,incidents},signal,now());
    if(recovered){
      state=recovered.state;decisions=recovered.decisions;incidents=recovered.incidents;pending=null;mark=null;
      save();audit('RECOVERY_AUTO_EXCLUDED',{signalId:signal.id,reason:'NEXT_SIGNAL_INDEPENDENT'});
    }
  }
  if(state.rulesV2){
    if(signal.symbol!=='NSE:NIFTY'||signal.timeframe!=='3') { decide(signal,'INVALID_SIGNAL');return; }
    if(reviewRequired()){decide(signal,'RECOVERY_REVIEW_REQUIRED');return;}
    state=receiveHamsLimit(state,{...signal,interval:3},now());decisions=state.rulesV2.decisions;save();if(state.rulesV2.setup?.triggered)tryEntry();return;
  }
  if (pending) { decide(pending.signal,'SUPERSEDED'); pending=null; }
  if (state.seen.includes(`${signal.strategyId}:${signal.id}`)) return;
  if (reviewRequired()) { decide(signal,'RECOVERY_REVIEW_REQUIRED'); return; }
  if (state.position) {
    state=enterHams(state,signal,{at:now(),spot:spot?.price || 1,chain:[],candle:null});
    decide(signal,state.status);
    // Opposite alert closes the current position; no unconfirmed delayed reversal.
    return;
  }
  if (!state.enabled) { decide(signal,'DISABLED'); return; }
  if (!owned() || !spot || Date.now()-spot.at>5000) { decide(signal,'FRESH_INDEX_DATA_REQUIRED'); return; }
  const at=now(), chain=contractQuotes(at), selected=hamsContract(spot.price,signal.action==='BUY'?'CE':'PE',chain,at);
  if (!selected) { decide(signal,'MISSING_FRESH_1_ITM_CONTRACT'); return; }
  const savedSpot=spot.price;
  decide(signal,'LOADING_COMPLETED_3M_OPTION_CANDLE');
  const end=Math.floor(Date.parse(signal.closedAt)/1000);
  const result=await api(`data/history?symbol=${encodeURIComponent(selected.id)}&resolution=3&date_format=0&range_from=${end-3600}&range_to=${end}&cont_flag=1`);
  const candle=(result.candles||[]).find(c=>Number(c[0])*1000+180000===Date.parse(signal.closedAt));
  if (!candle || !(Number(candle[3])>0)) { decide(signal,'MATCHING_PREMIUM_CANDLE_UNAVAILABLE'); return; }
  pending={signal,spot:savedSpot,candle:{contractId:selected.id,openedAt:new Date(Number(candle[0])*1000).toISOString(),closedAt:signal.closedAt,low:Number(candle[3])}};
  save(); tryEntry();
}
async function poll() {
  if (busy || !owned()) return; busy=true;
  lastPollStartedAt=now();const finish=diagnostics.begin('signal.poll');let pollError;
  try {
    const r=await db.from(TABLE).select('id,received_at,strategy_id,signal,raw_payload').eq('secret_hash',owner).in('strategy_id',[hamsFinalRules.strategyId,'__hams_final_control__']).gte('received_at',pollAfter).order('received_at').order('id').limit(1000);
    if (r.error || r.data?.length===1000) throw storageError('SIGNAL_STORAGE_UNAVAILABLE',r.error);
    // Audited recovery controls must precede any queued independent signals.
    const rows=[...(r.data||[])].sort((a,b)=>Number(Boolean(b.raw_payload?.reconstruction))-Number(Boolean(a.raw_payload?.reconstruction)));
    for(const value of rows) {
      if(processed.has(value.id)) continue;
      if(value.strategy_id==='__hams_final_control__') {
        if(value.raw_payload?.reconstruction) {
          const result=applyReconstruction(state.rulesV2,incidents,value.raw_payload.reconstruction,env.ALGO_CONNECTION_ENCRYPTION_KEY||env.SUPABASE_SERVICE_ROLE_KEY,owner,'hams',now());
          if(result.applied) {
            state=project(state,result.state);incidents=result.incidents;decisions=structuredClone(result.state.decisions);pending=null;mark=null;
            lastControl={id:value.id,at:value.received_at,enabled:false};
            save();audit('PAPER_RECONSTRUCTION',{id:value.raw_payload.reconstruction.payload.id,fillVerified:false});
          }
          processed.add(value.id);continue;
        }
        if(lastControl && (Date.parse(value.received_at)<Date.parse(lastControl.at) || (value.received_at===lastControl.at && value.id===lastControl.id))) { processed.add(value.id);continue; }
        if(value.raw_payload?.acknowledgeRecovery===true) {
          const at=now();
          const unresolved=new Set(incidents.filter(i=>!i.acknowledgedAt).map(i=>i.signalId));
          incidents=incidents.map(i=>i.acknowledgedAt?i:{...i,acknowledgedAt:at,status:'EXCLUDED_UNVERIFIED'});
          decisions=decisions.map(d=>unresolved.has(d.id)?{...d,status:'EXCLUDED_UNVERIFIED',reason:'Unverified result explicitly excluded after recovery review; no exit or P&L invented.',decidedAt:at}:d);
          if(state.position && incidents.some(i=>i.position?.signalId===state.position.signalId&&i.acknowledgedAt)) {
            state.position=null;state.pendingExit=null;mark=null;
            if(state.rulesV2){state.rulesV2.position=null;state.rulesV2.pendingExit=null;state.rulesV2.setup=null;state.rulesV2.mark=null;state.rulesV2.status=state.enabled?'WAITING_FOR_SIGNAL':'DISABLED';}
          }
          state.status=state.position?'OPEN':state.enabled?'WAITING_FOR_SIGNAL':'DISABLED';pending=null;
        }
        if(typeof value.raw_payload?.emergencyId==='string'&&state.rulesV2){state=emergencyHamsLimit(state,value.raw_payload.emergencyId,value.received_at);pending=null;}
        else if(typeof value.raw_payload?.enabled==='boolean'&&!(value.raw_payload.enabled&&state.rulesV2&&!canArmNifty(state.rulesV2,value.received_at))) { state=setHamsEnabled(state,value.raw_payload.enabled); if(!state.enabled)pending=null; }
        lastControl={id:value.id,at:value.received_at,enabled:state.enabled};
        if(reviewRequired())state.status='RECOVERY_REVIEW_REQUIRED';
        save();
      } else {
        const s=value.signal, candle=s?.metadata?.hamsFinalPaper;
        if(candle?.kind==='SIGNAL' && s.timeframe==='3' && ['BUY','SELL'].includes(s.action)) {
          const signal={ strategyId:s.strategyId,id:s.id,action:s.action,symbol:s.symbol,timeframe:s.timeframe,closedAt:candle.closedAt,receivedAt:value.received_at,high:candle.high,low:candle.low };
          diagnostics.write('SIGNAL_PROCESSING',{signalId:signal.id,receivedAt:signal.receivedAt,signalClosedAt:signal.closedAt,receiptToProcessingMs:Date.now()-Date.parse(signal.receivedAt),indexAgeMs:spot?Date.now()-spot.at:null,lastPollStartedAt,lastPollFinishedAt,lastRefreshStartedAt,lastRefreshFinishedAt});
          try { await prepare(signal); } catch(error) { diagnostics.failure('signal.prepare',error);decide(signal,'FYERS_CANDLE_REQUEST_FAILED'); }
        }
      }
      processed.add(value.id);
    }
    if(r.data?.length) pollAfter=new Date(Date.parse(r.data.at(-1).received_at)-60000).toISOString();
  } catch(error){pollError=error;throw error;} finally { lastPollFinishedAt=now();finish(pollError);busy=false; }
}
async function main() {
  journal = new HamsJournal(directory,owner);
  const durable = journal.read();
  const previous=await db.from(TABLE).select('received_at,raw_payload').eq('secret_hash',owner).eq('strategy_id',STRATEGY).eq('signal_id','state').maybeSingle();
  if(previous.error)throw storageError('STATE_STORAGE_UNAVAILABLE',previous.error);
  if(previous.data && Date.now()-Date.parse(previous.data.received_at)<15000)throw new Error('ANOTHER_HAMS_WORKER_ACTIVE');
  const cloud=previous.data?.raw_payload?.state ? {...previous.data.raw_payload,owner,savedAt:previous.data.raw_payload.savedAt||previous.data.received_at} : null;
  const local=!durable&&fs.existsSync(checkpoint)?JSON.parse(fs.readFileSync(checkpoint,'utf8')):null;
  const saved=selectSnapshot([durable,cloud,local],owner);
  if(saved) { state=saved.state; decisions=saved.decisions||[]; incidents=saved.incidents||[];lastControl=saved.lastControl||null;revision=saved.revision||0; }
  const records=await loadHamsRecords(db,owner);
  const recovered=hamsRecoveryView(state,incidents,records);
  state=recovered.state;incidents=recovered.incidents;
  // Restore the most recent explicit switch, not an empty default from an old failed startup.
  if(!lastControl) {
    const controls=await db.from(TABLE).select('id,received_at,raw_payload').eq('secret_hash',owner).eq('strategy_id','__hams_final_control__').order('received_at',{ascending:false}).order('id',{ascending:false}).limit(1);
    if(controls.error)throw Error('HAMS_CONTROL_STORAGE_UNAVAILABLE');
    const control=controls.data?.[0];
    if(control&&typeof control.raw_payload?.enabled==='boolean'){
      if(typeof control.raw_payload.emergencyId==='string'&&state.rulesV2)state=emergencyHamsLimit(state,control.raw_payload.emergencyId,control.received_at);
      else if(!(control.raw_payload.enabled&&state.rulesV2&&!canArmNifty(state.rulesV2,control.received_at)))state=setHamsEnabled(state,control.raw_payload.enabled);
      lastControl={id:control.id,at:control.received_at,enabled:state.enabled};
    }
  }
  // Preserve evidence of legacy entries whose detailed checkpoint was already lost.
  for(const name of fs.readdirSync(directory).filter(f=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))) {
    for(const line of fs.readFileSync(path.join(directory,name),'utf8').split('\n').filter(Boolean)) {
      let e;try{e=JSON.parse(line);}catch{continue;}
      if(e.type==='DECISION'&&e.value?.status==='OPEN'&&state.position?.signalId!==e.value.id&& !state.trades.some(t=>t.signalId===e.value.id)) {
        const id=`legacy-entry:${hash(e.value.id)}`;
        if(!incidents.some(i=>i.id===id))incidents.push({id,signalId:e.value.id,at:e.at,status:'ENTRY_RECORD_LOST',reason:'An entry was recorded before the legacy state-loss bug. Entry details and exit are unavailable; P&L is unverified.'});
        if(!decisions.some(d=>d.id===e.value.id))decisions.push({id:e.value.id,receivedAt:e.value.receivedAt||e.at,decidedAt:now(),status:incidents.find(i=>i.id===id).acknowledgedAt?'EXCLUDED_UNVERIFIED':'ENTRY_RECORD_LOST',reason:'Legacy entry evidence preserved; no verified exit or P&L is available.'});
        const key=`${hamsFinalRules.strategyId}:${e.value.id}`;if(!state.seen.includes(key))state.seen.push(key);
      }
    }
  }
  if(state.position) {
    const id=`interrupted:${hash(state.position.signalId+state.position.openedAt)}`;
    if(!incidents.some(i=>i.id===id||i.position?.signalId===state.position.signalId))incidents.push({id,signalId:state.position.signalId,at:now(),status:'OPEN_POSITION_REQUIRES_REVIEW',position:structuredClone(state.position),reason:'Position preserved after restart. The unobserved price path cannot establish a verified exit.'});
  }
  if(reviewRequired())state.status='RECOVERY_REVIEW_REQUIRED';
  if(!reviewRequired()){
    const upgrading=!state.rulesV2;
    state=initializeHamsLimits(state,now());
    initializeLossCycle();
    if(upgrading)state.rulesV2.decisions=structuredClone(decisions);
  }
  pollAfter=saved?.pollAfter || previous.data?.received_at || now();
  connection=await credentials();
  const response=await fetch('https://public.fyers.in/sym_details/NSE_FO.csv',{signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw new Error('CONTRACT_MASTER_UNAVAILABLE');
  master=parse(await response.text(),{skip_empty_lines:true}).filter(r=>r[13]==='NIFTY'&&['CE','PE'].includes(r[16])).map(r=>({id:r[9],expiry:day(new Date(Number(r[8])*1000).toISOString()),strike:Number(r[15]),side:r[16],lotSize:Number(r[3])})).filter(c=>c.expiry>=day(now()));
  if(!master.length)throw new Error('NO_CONTRACTS');
  const result=await api(`data/options-chain-v3?symbol=${encodeURIComponent(INDEX)}&strikecount=12`);
  const symbols=(result.data?.optionsChain||[]).filter(r=>['CE','PE'].includes(r.option_type)).map(r=>r.symbol);
  if(!symbols.length)throw new Error('NO_OPTION_SUBSCRIPTIONS');
  if(process.argv.includes('--check')) { console.log(JSON.stringify({accountBindingVerified:true,fyersDataAccess:true,optionSymbols:symbols.length,mode:'PAPER',stateWritten:false})); return; }
  lease=now();
  const claim=row('state',lease,{workerId,owner,state,decisions,incidents,lastControl,pollAfter,revision,savedAt:saved?.savedAt||now(),workerStatus:'CONNECTING'});
  const claimResult=previous.data ? await db.from(TABLE).update(claim).eq('secret_hash',owner).eq('strategy_id',STRATEGY).eq('signal_id','state').eq('received_at',previous.data.received_at).select('id') : await db.from(TABLE).insert(claim).select('id');
  if(claimResult.error || claimResult.data?.length!==1)throw storageError('LEASE_CLAIM_FAILED',claimResult.error);
  claimed = true;
  journal.initialize({owner,state,decisions,incidents,lastControl,revision,savedAt:saved?.savedAt||now()});
  initialized = true;
  ack=Date.parse(lease);
  if(process.argv.includes('--arm')){state=setHamsEnabled(state,true);lastControl={id:`cli-arm:${workerId}`,at:now(),enabled:true};}
  save();
  await flushLedger();
  socket=fyersDataSocket.getInstance(`${connection.appId}:${connection.accessToken}`,directory,false);
  socket.on('connect',()=>{status=publishFailures?'STORAGE_RETRY':'READY';quotes.clear();depths.clear();spot=null;indiaVix=undefined;activeLtp=undefined;socket.subscribe([INDEX,...new Set(symbols)]);socket.subscribe([...new Set(symbols)],true);try{socket.subscribe([INDIA_VIX]);}catch(error){diagnostics.failure('feed.vix.subscribe',error);}});
  socket.on('message',onMessage);socket.on('error',error=>{diagnostics.failure('feed.socket',error);status='FEED_ERROR';feedAt=null;activeLtp=undefined;});socket.on('close',()=>{diagnostics.write('FEED_DISCONNECTED');status='FEED_DISCONNECTED';feedAt=null;activeLtp=undefined;});
  socket.connect(); if(socket.autoreconnect)socket.autoreconnect(50);
  save(); console.log('HAMS Final paper worker started; read-only FYERS data.');
  diagnostics.write('STARTED');
  let sampleAt=Date.now(),sampleCpu=process.cpuUsage(),lastTimer=Date.now(),maxLoopLagMs=0;
  diagnosticsTimer=setInterval(()=>{
    const at=Date.now();maxLoopLagMs=Math.max(maxLoopLagMs,Math.max(0,at-lastTimer-1000));lastTimer=at;
    if(at-sampleAt>=30000){const cpu=process.cpuUsage(sampleCpu);diagnostics.sample({rssBytes:process.memoryUsage().rss,cpuMs:(cpu.user+cpu.system)/1000,sampleWindowMs:at-sampleAt,maxLoopLagMs,lastPollStartedAt,lastPollFinishedAt,lastRefreshStartedAt,lastRefreshFinishedAt,signalPollAgeMs:lastPollStartedAt?at-Date.parse(lastPollStartedAt):null});sampleAt=at;sampleCpu=process.cpuUsage();maxLoopLagMs=0;}
  },1000);diagnosticsTimer.unref();
  let lastRefresh=Date.now();
  while(!stopped) {
    await new Promise(r=>setTimeout(r,250));
    if(Date.now()-ack>2000&&Date.now()>=publishRetryAt&&!publishing) void diagnostics.run('snapshot.publish',publish).catch(error=>stopWorker('snapshot.publish',error,'LEASE_OR_STORAGE_LOST'));
    if(!flushing)void diagnostics.run('ledger.flush',flushLedger).catch(()=>{status='HAMS_LEDGER_SYNC_RETRY';});
    if(!busy) void poll().catch(()=>{status='SIGNAL_STORAGE_UNAVAILABLE';});
    probePendingOwnership();
    guardOwnershipPause();
    if(!state.rulesV2||state.position||state.rulesV2.setup?.triggered)tryEntry();
    if(pending && Date.now()-Date.parse(pending.signal.closedAt)>=180000) { decide(pending.signal,'MISSED_SIGNAL_CLOSE');pending=null;save(); }
    if(Date.now()-lastRefresh>60000&&!refreshing){lastRefresh=Date.now();startRefresh();}
  }
  throw new Error('HAMS_WORKER_STOPPED');
}
process.on('SIGTERM',()=>{diagnostics.stop('signal.SIGTERM',new Error('External termination signal'));stopped=true;save();socket?.close?.();process.exit(0);});
main().catch(e=>{diagnostics.stop('main',e);stopped=true;try{save();}catch(error){diagnostics.failure('shutdown.save',error);}diagnostics.sample({exitCode:1});console.error(JSON.stringify({at:now(),workerId,error:diagnostics.errorInfo(e),firstStop:diagnostics.firstStop}));process.exit(1);});
