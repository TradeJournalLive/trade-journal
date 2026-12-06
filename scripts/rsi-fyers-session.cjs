'use strict';
const {fork}=require('node:child_process');
const path=require('node:path');
const SESSION_URL='https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/session';
const appIdPattern=/^[A-Za-z0-9]{5,76}-100$/;
const feedSteps=new Set(['feed.start','feed.connection','feed.processing','fyers.subscription.refresh']);
const feedCodes=new Set(['FYERS_INVALID_ACCESS_TOKEN','FYERS_CONTRACT_MASTER_UNAVAILABLE','FYERS_OPTION_CHAIN_UNAVAILABLE','FYERS_CONTRACT_SELECTION_EMPTY','FYERS_SOCKET_CLOSED','FYERS_SOCKET_ERROR','FYERS_REQUEST_TIMEOUT','FEED_PROCESSING_FAILED','FYERS_INDIA_VIX_SUBSCRIBE_FAILED']);

function feedFailure(value, fallback='feed.connection'){
  const step=feedSteps.has(value?.step)?value.step:fallback;
  const raw=String(value?.error?.code??value?.code??value?.error?.message??'');
  const code=raw==='-15'?'FYERS_INVALID_ACCESS_TOKEN':feedCodes.has(raw)||/^FYERS_UPSTREAM_(?:NEG_)?[0-9]{1,6}$/.test(raw)?raw:
    /^-?[0-9]{1,6}$/.test(raw)?'FYERS_UPSTREAM_'+raw.replace('-','NEG_'):
    value?.error?.name==='TimeoutError'?'FYERS_REQUEST_TIMEOUT':'RSI_SESSION_FEED_FAILED';
  return {step,code};
}

function requireFreshRsiQuotes(lastTickAt,now=Date.now()){
  const age=now-Date.parse(lastTickAt);
  if(!Number.isFinite(age)||age<0||age>5000)throw Error('RSI_FRESH_QUOTES_REQUIRED');
}

async function readSession(key,fetcher=fetch){
  if(!/^[a-f0-9]{64}$/.test(key??''))throw Error('RSI_SESSION_KEY_INVALID');
  const res=await fetcher(SESSION_URL,{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(5000)});
  if(!res.ok)throw Error('RSI_SESSION_HTTP_'+res.status);
  const session=await res.json();
  if(!appIdPattern.test(session?.appId??'')||typeof session.accessToken!=='string'||
    !session.accessToken||session.accessToken.length>8192||/\s/.test(session.accessToken))throw Error('RSI_SESSION_INVALID');
  return {appId:session.appId,accessToken:session.accessToken};
}

function startSessionFeed({key,directory,onTick,onError,required=()=>[],fetcher=fetch,spawn=fork}){
  let child,session,closed=false,busy=false;
  function stopChild(){
    const previous=child;child=undefined;session=undefined;
    if(previous&&!previous.killed)previous.kill();
  }
  async function refresh(){
    if(closed||busy)return;
    busy=true;
    try{
      const next=await readSession(key,fetcher);
      if(closed||child&&session?.accessToken===next.accessToken&&session?.appId===next.appId)return;
      stopChild();
      const subprocess=spawn(path.join(__dirname,'rsi-fyers-session.cjs'),['feed'],{env:{PATH:process.env.PATH,TZ:'UTC'},stdio:['ignore','ignore','ignore','ipc']});
      child=subprocess;session=next;let terminalFailure=false;
      subprocess.on('message',message=>{
        if(child!==subprocess||closed)return;
        if(message?.tick){try{onTick(message.tick);}catch{onError({step:'feed.processing',code:'RSI_SESSION_TICK_FAILED'});}}
        if(message?.failure){terminalFailure=message.terminal===true;onError(feedFailure(message.failure));}
      });
      const failed=()=>{if(child===subprocess){stopChild();if(!terminalFailure)onError({step:'feed.connection',code:'RSI_SESSION_FEED_STOPPED'});}};
      subprocess.once('exit',failed);subprocess.once('error',failed);
      subprocess.send({session:next,directory,required:required()},err=>{if(err)failed();});
    }catch(error){if(!closed){if(['RSI_SESSION_HTTP_401','RSI_SESSION_HTTP_404','RSI_SESSION_HTTP_409'].includes(error.message))stopChild();onError({step:'feed.session',code:/^RSI_SESSION_[A-Z0-9_]+$/.test(error.message)?error.message:'RSI_SESSION_UNAVAILABLE'});}}
    finally{busy=false;}
  }
  const timer=setInterval(refresh,60000);timer.unref();
  const options=setInterval(()=>{if(child?.connected)child.send({required:required()},()=>{});},1000);options.unref();
  void refresh();
  return ()=>{closed=true;clearInterval(timer);clearInterval(options);stopChild();};
}

if(require.main===module&&process.argv[2]==='feed'){
  let required=[],stop,started=false,sending=false;
  process.on('message',async ({session,directory,required:ids})=>{
    if(Array.isArray(ids))required=ids;
    if(!session||started)return;
    started=true;
    try{
      stop=await require('./independent-paper-feed.cjs').startIndependentFeed({...session,directory,includeIndiaVix:true,required:()=>required,
        onTick:tick=>{if(process.connected&&!sending){sending=true;process.send({tick},()=>{sending=false;});}},
        onError:failure=>{if(process.connected)process.send({failure:feedFailure(failure)},()=>{});}});
    }catch(error){if(process.connected)process.send({failure:feedFailure({error},'feed.start'),terminal:true},()=>process.exit(1));else process.exit(1);}
  });
  process.once('disconnect',()=>{stop?.();process.exit(0);});
}
module.exports={readSession,startSessionFeed,requireFreshRsiQuotes};
