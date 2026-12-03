'use strict';

const {load}=require('./independent-paper-engine.cjs');
const {niftyFreshSessionAt,niftyPaperStatus}=load('niftyLossCycle');
const endpoint='https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/portfolio';

function projectRsiPortfolio(state,option){
  const rules=state.rules;
  const dashboard=niftyPaperStatus(rules,'RUNNING',state.feedAt,Boolean(state.review));
  const verified=rules.trades.filter(t=>Date.parse(t.openedAt)>=Date.parse(niftyFreshSessionAt)&&!t.reconstruction&&Number.isFinite(t.pnl));
  dashboard.winRate={wins:verified.filter(t=>t.pnl>0).length,closed:verified.length};
  if(dashboard.position){
    const quote=option?.contract===dashboard.position.contract?option:null;
    Object.assign(dashboard.position,{openedAt:rules.position.openedAt,ltp:quote?.ltp??null,ltpAt:quote?.at??null});
  }
  const trades=rules.trades.slice(-50).reverse().map(t=>({
    id:t.signalId,contract:t.contract.id,lots:t.lots,openedAt:t.openedAt,closedAt:t.closedAt,
    entry:t.entry,exit:t.exit,charges:Number.isFinite(t.grossPnl)&&Number.isFinite(t.pnl)?Math.round((t.grossPnl-t.pnl)*100)/100:null,
    pnl:t.pnl,reason:t.reason,reconstructed:Boolean(t.reconstruction)
  }));
  return {dashboard,trades};
}

function startRsiPortfolioReporter({key,engine,option,request=fetch,clock=Date.now,intervalMs=15000,onResult=()=>{}}){
  let closed=false,busy=false,acknowledged='';
  async function publish(){
    if(closed||busy)return;
    busy=true;
    try{
      const state=engine.read('current').state;
      const view=projectRsiPortfolio(state,option(state.rules.position?.contract.id));
      const signature=JSON.stringify({...view,dashboard:{...view.dashboard,feedAt:view.dashboard.position?view.dashboard.feedAt:null}});
      if(signature===acknowledged)return;
      const response=await request(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({publishedAt:new Date(clock()).toISOString(),...view})});
      if(closed)return;
      if(!response.ok){onResult('HTTP_'+response.status);return;}
      acknowledged=signature;onResult('SYNCED');
    }catch{if(!closed)onResult('UNAVAILABLE');}
    finally{busy=false;}
  }
  const timer=setInterval(()=>void publish(),intervalMs);timer.unref();void publish();
  return ()=>{closed=true;clearInterval(timer);};
}

module.exports={projectRsiPortfolio,startRsiPortfolioReporter};
