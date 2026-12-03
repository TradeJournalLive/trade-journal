'use strict';

const url='https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/signals';

function startRsiSignalReporter({key,engine,request=fetch,onResult=()=>{},intervalMs=15000}){
  let closed=false,busy=false;
  const acknowledged=new Map();
  async function flush(){
    if(closed||busy)return;
    busy=true;
    try{
      const receipts=engine.store.recentSignals(50);
      if(!receipts.length)return;
      const decisions=new Map(engine.read('current').state.rules.decisions.map(d=>[d.id,d.status]));
      const batch=receipts.filter(row=>row.strategyId==='nifty_rsi_kernal_1m_v1'&&/^rsi-kernal-[\dTZ:.-]+-NIFTY-(BUY|SELL)$/.test(row.id)).map(({id,action,closedAt,receivedAt,processed})=>{
        const decision=decisions.get(id);
        const status=/^[A-Z_]{1,64}$/.test(decision??'')?decision:processed?'PROCESSED':'RECEIVED';
        return {id,action,closedAt,receivedAt,status};
      }).filter(row=>acknowledged.get(row.id)!==row.status);
      if(!batch.length)return;
      const response=await request(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(batch)});
      if(closed)return;
      if(!response.ok){onResult('HTTP_'+response.status);return;}
      const result=await response.json();
      if(result.stored!==batch.length){onResult('ACK_MISMATCH');return;}
      for(const item of batch)acknowledged.set(item.id,item.status);
      const visible=new Set(receipts.map(item=>item.id));
      for(const id of acknowledged.keys())if(!visible.has(id))acknowledged.delete(id);
      onResult('SYNCED');
    }catch{if(!closed)onResult('UNAVAILABLE');}
    finally{busy=false;}
  }
  const timer=setInterval(flush,intervalMs);timer.unref();
  void flush();
  return ()=>{closed=true;clearInterval(timer);};
}

module.exports={startRsiSignalReporter};
