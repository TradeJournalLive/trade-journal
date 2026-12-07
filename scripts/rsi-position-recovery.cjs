'use strict';

const {hash,issue}=require('./independent-paper-store.cjs');
const minute=60000, freshness=5000, offset=330*minute;
const positive=value=>Number.isFinite(value)&&value>0;
const iso=value=>new Date(value).toISOString();
const money=value=>Math.round(value*100)/100;

function requireRecovery(state,command){
  const {rules,review}=state,p=rules.position;
  if(!/^[a-f0-9]{64}$/.test(command?.incidentId??'')||!p||review?.id!==command.incidentId||review.signalId!==p.signalId||!review.positionOpen||command.contract!==p.contract.id||command.openedAt!==p.openedAt)
    throw issue('RSI_RECOVERY_POSITION_MISMATCH');
  if(rules.setup||rules.pendingExit||rules.emergency?.pending)throw issue('RSI_RECOVERY_PENDING_EXECUTION');
  return p;
}

function timeCutoff(openedAt,endMinute){
  const shifted=Date.parse(openedAt)+offset;
  return Math.floor(shifted/86400000)*86400000+endMinute*minute-offset;
}

function safeRange(p,low,high){
  if(!positive(low)||!positive(high)||low>high)throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
  if(low<=p.stop||high>=p.target)throw issue('RSI_RECOVERY_EARLIER_EXIT_POSSIBLE');
}

function verifyBidResume(state,p,command,latestTick,now,cutoff){
  const windows=command.windows,review=state.review;
  if(command.source!=='FYERS_BID_HISTORY'||!Array.isArray(windows)||!windows.length||windows.length>15000)throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
  if(now>=cutoff)throw issue('RSI_RECOVERY_SESSION_ENDED');
  const at=Date.parse(latestTick?.at);
  const q=latestTick?.chain?.find(value=>value.id===p.contract.id);
  const quoteAt=Date.parse(q?.at);
  if(!(at<=now&&now-at<=freshness&&quoteAt<=at&&now-quoteAt<=freshness)||!positive(q?.bid)||!(q.ask>=q.bid))throw issue('RSI_RECOVERY_FRESH_QUOTE_REQUIRED');
  safeRange(p,q.bid,q.bid);
  // The operator supplies contiguous bid extrema, not traded-price candles or spot samples.
  const entry=Date.parse(p.openedAt), gapStart=Math.max(entry,Math.min(...[review.lastFeedAt,review.lastActiveQuoteAt,review.at].map(value=>Date.parse(value)).filter(Number.isFinite)));
  let covered=windows[0]?.[0];
  if(!Number.isSafeInteger(covered)||covered<entry||covered>gapStart)throw issue('RSI_RECOVERY_EVIDENCE_GAP');
  for(const row of windows){
    if(!Array.isArray(row)||row.length!==4)throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
    const [from,to,low,high]=row;
    if(from!==covered||!Number.isSafeInteger(to)||to<=from||to-from>freshness||to>quoteAt)throw issue('RSI_RECOVERY_EVIDENCE_GAP');
    safeRange(p,low,high);covered=to;
  }
  if(quoteAt-covered>freshness)throw issue('RSI_RECOVERY_EVIDENCE_GAP');
  state.feedAt=latestTick.at;state.activeQuoteAt=q.at;
  state.rules.mark=q.bid;state.rules.status='OPEN';
  return {status:'RESUMED_WITH_REVIEWED_BID_HISTORY',windowStart:iso(windows[0][0]),windowEnd:iso(covered),observations:windows.length};
}

function settleTimeEstimate(state,p,command,now,cutoff,core,cycle){
  const bars=command.bars,start=Math.floor(Date.parse(p.openedAt)/minute)*minute;
  if(command.source!=='FYERS_1M_OHLC'||!Array.isArray(bars)||!bars.length||bars.length>400||start>=cutoff)
    throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
  if(now<cutoff+minute)throw issue('RSI_RECOVERY_CUTOFF_CANDLE_INCOMPLETE');
  if(bars.length!==(cutoff-start)/minute+1)throw issue('RSI_RECOVERY_EVIDENCE_GAP');
  for(const [i,row] of bars.entries()){
    if(!Array.isArray(row)||row.length!==5)throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
    const [at,open,high,low,close]=row;
    if(at!==start+i*minute)throw issue('RSI_RECOVERY_EVIDENCE_GAP');
    if(![open,high,low,close].every(positive)||low>Math.min(open,close)||high<Math.max(open,close))throw issue('INVALID_RSI_RECOVERY_EVIDENCE');
    if(at<cutoff)safeRange(p,low,high);
  }
  const r=state.rules,exit=bars.at(-1)[1],closedAt=iso(cutoff),approvedAt=iso(now);
  if(!r.lossCycle)throw issue('RSI_RECOVERY_LOSS_CYCLE_UNAVAILABLE');
  const costs=core.optionCosts(p.entry,exit,p.quantity),grossPnl=money((exit-p.entry)*p.quantity),pnl=money(grossPnl-costs.total);
  const windowEnd=iso(cutoff+minute),evidenceHash=hash({contract:p.contract.id,data:bars});
  const reconstruction={id:'rsi-time-exit:'+state.review.id,source:command.source,fillVerified:false,approvedAt,incidentAt:state.review.at,windowStart:closedAt,windowEnd,evidenceHash};
  r.trades.push({...p,exit,closedAt,reason:'TIME_EXIT',pnl,grossPnl,costs,exitLimit:exit,reconstruction});
  r.balance=money(r.balance+pnl);
  cycle.finishNiftyCycleTrade(r,pnl,'TIME_EXIT');
  r.position=null;r.mark=null;r.enabled=false;r.status='DISABLED';
  return {status:'CLOSED_RECONSTRUCTED_ESTIMATE',windowStart:iso(start),windowEnd,observations:bars.length,exit,closedAt,pnl,charges:costs.total};
}

function afterCutoff(queued,action,cutoff,now){
  if(!queued.length)return [];
  const nextSessionDay=(Math.floor((cutoff+offset)/86400000)+1)*86400000-offset;
  if(action!=='TIME_EXIT_ESTIMATE'||queued.length>50||queued.some(({signal})=>{
    const closed=Date.parse(signal?.closedAt),received=Date.parse(signal?.receivedAt);
    return !signal?.id||!(closed>=cutoff&&closed<nextSessionDay&&received>=closed&&received<=now);
  }))throw issue('RSI_RECOVERY_UNPROCESSED_SIGNALS');
  return queued;
}

function recoverRsiPosition({state,command,latestTick,now,core,cycle,queued}){
  const p=requireRecovery(state,command),cutoff=timeCutoff(p.openedAt,core.limitRules.end);
  const {action,source}=command;
  const expired=afterCutoff(queued,action,cutoff,now);
  let result;
  if(action==='RESUME')result=verifyBidResume(state,p,command,latestTick,now,cutoff);
  else if(action==='TIME_EXIT_ESTIMATE')result=settleTimeEstimate(state,p,command,now,cutoff,core,cycle);
  else throw issue('INVALID_RSI_RECOVERY_ACTION');
  const data=action==='RESUME'?command.windows:command.bars;
  const expiration=expired.map(({signal})=>({id:signal.id,action:signal.action,closedAt:signal.closedAt,receivedAt:signal.receivedAt}));
  for(const signal of expiration)state.rules.decisions.push({id:signal.id,receivedAt:signal.receivedAt,decidedAt:iso(now),status:'SETUP_EXPIRED',reason:'Signal candle closed at or after the RSI session cutoff. No entry or reversal was eligible.'});
  state.lastRecovery={id:hash(['rsi-recovery',state.review.id]),incidentId:state.review.id,signalId:p.signalId,contract:p.contract.id,openedAt:p.openedAt,at:iso(now),action,source,evidenceHash:hash({contract:p.contract.id,data}),...result,...(expiration.length?{expiredSignals:expiration}:{})};
  state.review=null;
  return {state,expiredSignalSequences:expired.map(row=>row.seq)};
}

module.exports={recoverRsiPosition};
