'use strict';

const url='https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/control';

function startRsiPaperControls({key,engine,canEnable,request=fetch,clock=Date.now,intervalMs=30000,onError=()=>{}}){
  let closed=false,busy=false;
  async function poll(){
    if(closed||busy)return;
    busy=true;
    try{
      const before=engine.read('current').state.rules;
      if(!before.enabled&&!before.position&&!canEnable())return;
      const response=await request(url,{redirect:'error',signal:AbortSignal.timeout(5000),headers:{Authorization:'Bearer '+key}});
      if(closed)return;
      if(!response.ok){onError('HTTP_'+response.status);return;}
      const {command}=await response.json();
      if(!closed)onError(null);
      if(closed||!command||typeof command.enabled!=='boolean'||typeof command.id!=='string'||!/^[-a-f0-9]{36}$/.test(command.id))return;
      const state=engine.read('current').state.rules;
      if(state.seen.includes('control:'+command.id)||state.enabled===command.enabled)return;
      if(command.enabled){
        const age=clock()-Date.parse(command.requestedAt);
        if(!Number.isFinite(age)||age<0||age>120000||!canEnable())return;
      }
      engine.control('current',{id:command.id,enabled:command.enabled});
    }catch{if(!closed)onError('UNAVAILABLE');}
    finally{busy=false;}
  }
  const timer=setInterval(()=>void poll(),intervalMs);timer.unref();
  return ()=>{closed=true;clearInterval(timer);};
}
module.exports={startRsiPaperControls};
