'use strict';

const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {test}=require('node:test');
const {createIndependentPaperEngine,load}=require('../scripts/independent-paper-engine.cjs');
const {createIndependentPaperHttp}=require('../scripts/independent-paper-http.cjs');
const {projectRsiPortfolio}=require('../scripts/rsi-portfolio-report.cjs');

const base=Date.parse('2026-12-07T09:18:00Z');
const at=n=>new Date(base+n*1000).toISOString();
const contract='NSE:NIFTY26D0825700CE';
const strategyId='nifty_rsi_kernal_1m_v1';
const adminToken='test-admin-token-for-recovery-only';
const webhookSecret='test-webhook-secret-not-an-admin-token';

function fixture(t,{rsiOnly=true}={}){
  const dir=mkdtempSync(path.join(tmpdir(),'rsi-position-recovery-'));
  let now=base;
  const engine=createIndependentPaperEngine({file:path.join(dir,'paper.sqlite'),owner:'test-owner',clock:()=>now,rsiOnly,currentStrategyId:strategyId});
  t.after(()=>{try{engine.close();}finally{rmSync(dir,{recursive:true,force:true});}});
  function tick(n,bid=99,spot=25695){
    const timestamp=at(n);
    while(Date.parse(timestamp)-now>10000){now+=10000;engine.renew();}
    now=Date.parse(timestamp);engine.renew();
    const tick={at:timestamp,spot,chain:[{id:contract,expiry:'2026-12-08',strike:25700,side:'CE',lotSize:65,at:timestamp,bid,ask:bid+1,bidSize:6500,askSize:6500}]};
    engine.tick(tick);return tick;
  }
  function signal(n,action='BUY'){
    return engine.signal('current',{strategyId,symbol:'NSE:NIFTY',timeframe:1,signalId:'signal-'+n,action,automation:{mode:'PAPER',enabled:false},metadata:{niftyPaper:{kind:'SIGNAL',high:25699,low:25690,closedAt:at(n)}}});
  }
  const state=()=>engine.read('current').state;
  if(!rsiOnly)return {engine,state};
  engine.control('current',{enabled:true,id:'begin-test'});
  tick(0);signal(0);tick(1);tick(2,99,25701);
  const position=state().rules.position;
  assert.equal(position.entry,100);
  assert.equal(position.target,170);
  tick(9,105);
  const review=state().review;
  assert.equal(review.code,'MARKET_PRICE_GAP');
  const identity={incidentId:review.id,contract,openedAt:position.openedAt};
  const windows=[[base+2000,base+7000,95,110],[base+7000,base+11000,100,112]];
  const resume={...identity,action:'RESUME',source:'FYERS_BID_HISTORY',windows};
  // 14:48 entry, 14:50 exit. Use the cutoff candle open, not its later close.
  const settle={...identity,action:'TIME_EXIT_ESTIMATE',source:'FYERS_1M_OHLC',bars:[[base,100,109,92,104],[base+60000,104,121,100,115],[base+120000,115,179,104,144]]};
  return {engine,state,tick,signal,position,review,resume,settle};
}

test('verified-gap review preserves the position and normal monitoring handles the next target',t=>{
  const f=fixture(t),latest=f.tick(12,108),initial=f.state().rules.balance;
  const event=f.engine.recoverRsi(f.resume,latest);
  assert.equal(event.status,'RESUMED_WITH_REVIEWED_BID_HISTORY');
  assert.deepEqual(f.state().rules.position,f.position);
  assert.equal(f.state().review,null);
  assert.equal(f.state().rules.balance,initial);
  assert.equal(f.state().rules.mark,108);
  assert.equal(f.state().sessionInterrupted,true);
  assert.deepEqual(f.engine.recoverRsi(f.resume,latest),event);
  assert.throws(()=>f.engine.recoverRsi({...f.resume,source:'OTHER'},latest),/RSI_RECOVERY_RETRY_CONFLICT/);
  f.tick(13,171);
  assert.equal(f.state().rules.trades[0].reason,'PREMIUM_TARGET');
  assert.equal(f.state().rules.position,null);
  assert.deepEqual(f.engine.store.incidents().map(row=>row.id),[event.id,f.review.id]);
  assert.equal(f.engine.store.pending().filter(row=>row.kind==='INCIDENT_ACK').length,1);
});

test('stale live quotes, candle-only resume, mismatched positions and incoherent histories leave review untouched',t=>{
  const f=fixture(t),latest=f.tick(12,108),before=f.state();
  assert.throws(()=>f.engine.recoverRsi({...f.resume,contract:'WRONG'},latest),/RSI_RECOVERY_POSITION_MISMATCH/);
  assert.throws(()=>f.engine.recoverRsi(f.resume,{...latest,chain:[]}),/RSI_RECOVERY_FRESH_QUOTE_REQUIRED/);
  assert.throws(()=>f.engine.recoverRsi({...f.resume,source:'FYERS_1M_OHLC'},latest),/INVALID_RSI_RECOVERY_EVIDENCE/);
  assert.throws(()=>f.engine.recoverRsi({...f.resume,windows:[f.resume.windows[1]]},latest),/RSI_RECOVERY_EVIDENCE_GAP/);
  assert.throws(()=>f.engine.recoverRsi({...f.resume,windows:[[base+2000,base+7000,80,110]]},latest),/RSI_RECOVERY_EARLIER_EXIT_POSSIBLE/);
  assert.deepEqual(f.state(),before);
});

test('a new signal during the outage blocks both recovery actions atomically',t=>{
  const f=fixture(t),latest=f.tick(12,108);
  f.signal(12,'SELL');
  assert.throws(()=>f.engine.recoverRsi(f.resume,latest),/RSI_RECOVERY_UNPROCESSED_SIGNALS/);
  f.tick(181,115);
  assert.throws(()=>f.engine.recoverRsi(f.settle),/RSI_RECOVERY_UNPROCESSED_SIGNALS/);
  assert.equal(f.engine.health().pendingSignals,1);
  assert.deepEqual(f.state().rules.position,f.position);
});

test('time exit is a single labelled ledger estimate, uses the cutoff opening premium, and cannot rearm entries',t=>{
  const f=fixture(t);
  f.tick(121,115);
  assert.throws(()=>f.engine.recoverRsi(f.settle),/RSI_RECOVERY_CUTOFF_CANDLE_INCOMPLETE/);
  assert.throws(()=>f.engine.recoverRsi(f.resume),/RSI_RECOVERY_SESSION_ENDED/);
  f.tick(181,115);
  assert.throws(()=>f.engine.recoverRsi({...f.settle,bars:f.settle.bars.slice(1)}),/RSI_RECOVERY_EVIDENCE_GAP/);
  const possibleStop=structuredClone(f.settle);
  possibleStop.bars[0][3]=79;
  assert.throws(()=>f.engine.recoverRsi(possibleStop),/RSI_RECOVERY_EARLIER_EXIT_POSSIBLE/);
  const result=f.engine.recoverRsi(f.settle);
  const s=f.state();
  assert.equal(result.status,'CLOSED_RECONSTRUCTED_ESTIMATE');
  assert.equal(result.closedAt,at(120));assert.equal(result.exit,115);
  const costs=load('niftyLimitPaper').optionCosts(100,115,65).total;
  assert.equal(result.pnl,975-costs);
  assert.equal(s.rules.balance,1000000+result.pnl);
  assert.equal(s.rules.lossCycle.net,result.pnl);
  assert.equal(s.rules.lossCycle.count,1);
  assert.equal(s.rules.position,null);assert.equal(s.review,null);assert.equal(s.rules.enabled,false);
  assert.equal(s.rules.trades[0].reconstruction.fillVerified,false);
  assert.equal(s.rules.trades[0].reconstruction.evidenceHash,result.evidenceHash);
  assert.equal(projectRsiPortfolio(s).trades[0].reconstructed,true);
  assert.deepEqual(projectRsiPortfolio(s).dashboard.winRate,{wins:0,closed:0});
  assert.deepEqual(f.engine.recoverRsi(f.settle),result);
  assert.equal(f.state().rules.trades.length,1);
});

test('same-session alerts at and after cutoff are expired atomically, never backfilled as entries',t=>{
  const f=fixture(t);
  f.tick(120);f.signal(120,'SELL');
  f.tick(300);f.signal(300,'SELL');
  assert.equal(f.engine.health().pendingSignals,2);
  const inconsistent=structuredClone(f.settle);
  inconsistent.bars[0][3]=79;
  assert.throws(()=>f.engine.recoverRsi(inconsistent),/RSI_RECOVERY_EARLIER_EXIT_POSSIBLE/);
  assert.equal(f.engine.health().pendingSignals,2);
  const result=f.engine.recoverRsi(f.settle);
  assert.deepEqual(result.expiredSignals.map(s=>s.closedAt),[at(120),at(300)]);
  assert.equal(f.engine.health().pendingSignals,0);
  assert.ok(f.engine.store.recentSignals().filter(s=>s.action==='SELL').every(s=>s.processed));
  assert.equal(f.state().rules.decisions.filter(s=>s.status==='SETUP_EXPIRED').length,2);
  assert.equal(f.state().rules.trades.length,1);
  assert.deepEqual(f.engine.recoverRsi(f.settle),result);
});

function request(server,body,authorization){
  return new Promise(resolve=>{
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{url:'/recovery/rsi-kernal',method:'POST',headers:{authorization}});
    let status;
    server.emit('request',req,{writeHead(code){status=code;},end(value){resolve({status,value:JSON.parse(value)});}});
  });
}

test('only the RSI admin control can apply recovery; the TradingView secret and shared profiles cannot',async t=>{
  const f=fixture(t),latest=f.tick(12,108);
  const engine={...f.engine,recoverRsi:command=>f.engine.recoverRsi(command,latest)};
  const rsi=createIndependentPaperHttp({engine,adminToken,webhookSecret,rsiOnly:true});
  const shared=createIndependentPaperHttp({engine,adminToken,webhookSecret});
  assert.equal((await request(rsi,f.resume,'Bearer '+webhookSecret)).status,401);
  assert.equal((await request(shared,f.resume,'Bearer '+adminToken)).status,404);
  assert.equal((await request(rsi,{...f.resume,contract:'mismatch'},'Bearer '+adminToken)).value.error,'RSI_RECOVERY_POSITION_MISMATCH');
  const success=await request(rsi,f.resume,'Bearer '+adminToken);
  assert.equal(success.status,200);
  assert.equal(success.value.realOrdersEnabled,false);
  assert.equal(success.value.recovery.status,'RESUMED_WITH_REVIEWED_BID_HISTORY');
  const other=fixture(t,{rsiOnly:false});
  assert.throws(()=>other.engine.recoverRsi(f.resume),/RSI_RECOVERY_NOT_AVAILABLE/);
});
