'use strict';
const path=require('node:path');
const {createIndependentPaperEngine}=require('./independent-paper-engine.cjs');

const strategyId='nifty_rsi_kernal_1m_v1';
const slot='current'; // Internal slot in the one-strategy engine; never the production Current ledger.

function createSharedRsiPaper({directory,owner,clock=Date.now}){
  const engine=createIndependentPaperEngine({
    file:path.join(directory,'rsi-kernal.sqlite'),owner,clock,rsiOnly:true,currentStrategyId:strategyId,
  });
  let lastQuoteAt=null;
  return {
    receive(signal){
      if(signal?.strategyId!==strategyId||signal.symbol!=='NSE:NIFTY'||signal.timeframe!=='1'||
          !['BUY','SELL'].includes(signal.action)||signal.metadata?.rsiKernalPaper?.kind!=='SIGNAL')
        throw Error('INVALID_RSI_PAPER_SIGNAL');
      const age=clock()-Date.parse(signal.metadata.rsiKernalPaper.closedAt);
      if(!Number.isFinite(age)||age<0||age>60000)throw Error('RSI_SIGNAL_OUTSIDE_DELIVERY_WINDOW');
      return engine.signal(slot,{strategyId,signalId:signal.id,symbol:signal.symbol,action:signal.action,
        timeframe:signal.timeframe,automation:{enabled:false,mode:'PAPER'},
        metadata:{niftyPaper:signal.metadata.rsiKernalPaper}});
    },
    observe(tick){
      const at=Date.parse(tick?.at),indexAt=Date.parse(tick?.indexAt),now=clock();
      if(!Number.isFinite(indexAt)||indexAt>at||indexAt>now||now-indexAt>5000)
        throw Error('STALE_SHARED_RSI_INDEX');
      engine.tick(tick);
      lastQuoteAt=tick.at;
    },
    setEnabled(enabled,id){
      const age=clock()-Date.parse(lastQuoteAt);
      if(enabled&&(!Number.isFinite(age)||age<0||age>5000))throw Error('RSI_FRESH_QUOTES_REQUIRED');
      return engine.control(slot,{enabled,id});
    },
    read:()=>engine.read(slot),
    renew(){engine.renew();engine.watchdog();},
    close:()=>engine.close(),
  };
}

module.exports={createSharedRsiPaper,strategyId};
