// Deliberately separate from cloud-worker-host.cjs. Never starts production workers.
const path=require('node:path'),crypto=require('node:crypto');
const {realpathSync}=require('node:fs');
const {homedir}=require('node:os');
const {createIndependentPaperEngine}=require('./independent-paper-engine.cjs');
const {createIndependentPaperHttp}=require('./independent-paper-http.cjs');
const {createWorkerDiagnostics}=require('./worker-diagnostics.cjs');
const {observedRequest}=require('./paper-incident-report.cjs');
const {createQuoteReceiver}=require('./rsi-quote-relay.cjs');
const {requireFreshRsiQuotes,startSessionFeed}=require('./rsi-fyers-session.cjs');
function startIndependentPaperRunner(env=process.env){
  const {INDEPENDENT_PAPER_MODE:mode,INDEPENDENT_PAPER_WEBHOOK_SECRET:webhookSecret,INDEPENDENT_PAPER_ADMIN_TOKEN:adminToken}=env;
  const rsiOnly=env.INDEPENDENT_PAPER_PROFILE==='RSI_KERNAL';
  let file=env.INDEPENDENT_PAPER_DB;
  if(rsiOnly&&!file){
    const home=realpathSync(env.HOME||homedir());
    if(home==='/'||['/tmp','/private/tmp','/var/tmp','/private/var/tmp'].some(dir=>home===dir||home.startsWith(dir+'/')))
      throw Error('RSI_KERNAL_REQUIRES_PERSISTENT_HOME');
    file=path.join(home,'worker-private-storage','rsi-kernal','rsi-kernal.sqlite');
  }
  if(mode!=='SHADOW'||!file||!path.isAbsolute(file)||!webhookSecret||webhookSecret.length<(rsiOnly?32:16)||!adminToken||adminToken.length<32||(rsiOnly&&webhookSecret===adminToken))throw Error('EXPLICIT_PRIVATE_SHADOW_CONFIGURATION_REQUIRED');
  if(file.includes('/.paper-worker/')||file.endsWith('checkpoint.json'))throw Error('PRODUCTION_STORAGE_PATH_FORBIDDEN');
  if(rsiOnly&&(path.basename(file)!=='rsi-kernal.sqlite'||env.stageRoutes||env.stageHealth))throw Error('RSI_KERNAL_REQUIRES_DEDICATED_STORAGE');
  const sessionKey=env.RSI_FYERS_WORKER_KEY;
  if(sessionKey&&(!rsiOnly||!/^[a-f0-9]{64}$/.test(sessionKey)||env.INDEPENDENT_SYNTHETIC_INPUT==='1'||[adminToken,webhookSecret,env.RSI_QUOTE_RELAY_SECRET].includes(sessionKey)))throw Error('INVALID_RSI_SESSION_CONFIGURATION');
  const relaySecret=sessionKey?undefined:env.RSI_QUOTE_RELAY_SECRET;
  if(relaySecret&&(!rsiOnly||env.INDEPENDENT_SYNTHETIC_INPUT==='1'||!(/^[0-9a-f]{64}$/i.test(relaySecret))||[adminToken,webhookSecret].includes(relaySecret)))throw Error('INVALID_RSI_QUOTE_RELAY_CONFIGURATION');
  const directFeed=!relaySecret&&!sessionKey&&(env.INDEPENDENT_FYERS_APP_ID||env.INDEPENDENT_FYERS_TOKEN);
  if(directFeed&&(!env.INDEPENDENT_FYERS_APP_ID||!env.INDEPENDENT_FYERS_TOKEN||env.INDEPENDENT_SYNTHETIC_INPUT==='1'))throw Error('COMPLETE_READ_ONLY_FEED_CONFIGURATION_REQUIRED');
  const engine=createIndependentPaperEngine({file,owner:crypto.createHash('sha256').update(webhookSecret).digest('hex'),currentStrategyId:rsiOnly?'nifty_rsi_kernal_1m_v1':env.INDEPENDENT_CURRENT_STRATEGY_ID||'nifty_paper_feed_v1',rsiOnly});
  let stopped=false,lastFailure=null,lastTickAt=null,tickCount=0,maxTickMs=0;
  const feedConfigured=Boolean(sessionKey||relaySecret||directFeed);
  const acceptTick=tick=>{if(stopped)throw Error('EXECUTION_STOPPED');const start=performance.now();engine.tick(tick);maxTickMs=Math.max(maxTickMs,performance.now()-start);lastTickAt=tick.at;tickCount++;};
  const relay=relaySecret?createQuoteReceiver({secret:relaySecret,onTick:tick=>{try{acceptTick(tick);}catch(error){recordFailure({step:'feed.processing',code:error.code||'RSI_RELAY_TICK_FAILED',error});throw error;}}}):undefined;
  const diagnostics=createWorkerDiagnostics({emit:value=>console.error(JSON.stringify(value)),storagePath:path.dirname(file),secrets:()=>[webhookSecret,adminToken,sessionKey,relaySecret,env.INDEPENDENT_FYERS_TOKEN,env.INDEPENDENT_FYERS_SECRET,env.INDEPENDENT_STAGE_ADMIN_PASSWORD],context:()=>({mode:'SHADOW',stopped})});
  const health=()=>({...engine.health(),runnerStatus:stopped?'EXECUTION_STOPPED':'RUNNING',lastFailure,feed:{configured:feedConfigured,lastTickAt,ageMs:lastTickAt?Date.now()-Date.parse(lastTickAt):null,tickCount,maxTickMs},resources:{rssBytes:process.memoryUsage().rss},...(env.stageHealth?{staging:env.stageHealth()}:{} )});
  const server=createIndependentPaperHttp({engine:{...engine,health,control(strategy,change){
    if(stopped)throw Error('EXECUTION_STOPPED');
    if(rsiOnly&&change?.enabled===true)requireFreshRsiQuotes(lastTickAt);
    return engine.control(strategy,change);
  }},webhookSecret,adminToken,allowSynthetic:env.INDEPENDENT_SYNTHETIC_INPUT==='1',handleRequest:relay||env.stageRoutes,rsiOnly});
  let feed;
  const recordFailure=value=>{const raw=String(value.code||'UNKNOWN'),code=/^[A-Z][A-Z0-9_]{0,99}$|^\d+$/.test(raw)?raw:'FEED_PROCESSING_FAILED';if(value.step==='feed.processing')stopped=true;const error=value.error||Object.assign(new Error(code),{code});lastFailure={at:new Date().toISOString(),step:value.step,code,error:diagnostics.errorInfo(error)};diagnostics.failure(value.step,error);};
  if(sessionKey){
    const required=()=>{const r=engine.read('current').state.rules;return [r.position?.contract.id,r.setup?.attempt?.contractId,r.setup?.prepared?.contractId].filter(Boolean);};
    feed=startSessionFeed({key:sessionKey,directory:path.dirname(file),required,onTick:acceptTick,onError:recordFailure});
  }else if(directFeed){
    const {startIndependentFeed}=require('./independent-paper-feed.cjs');
    const required=()=>[...new Set((rsiOnly?['current']:['current','hams']).flatMap(s=>{const r=engine.read(s).state.rules;return [r.position?.contract.id,r.setup?.attempt?.contractId,r.setup?.prepared?.contractId].filter(Boolean);}))];
    feed=startIndependentFeed({appId:env.INDEPENDENT_FYERS_APP_ID,accessToken:env.INDEPENDENT_FYERS_TOKEN,directory:path.dirname(file),required,request:(url,init)=>observedRequest(diagnostics,'FYERS','fyers.http',url,init),onTick:tick=>{if(!stopped){const start=performance.now();engine.tick(tick);maxTickMs=Math.max(maxTickMs,performance.now()-start);lastTickAt=tick.at;tickCount++;}},onError:recordFailure}).catch(error=>{recordFailure({step:'feed.start',code:error.code||'FYERS_FEED_START_FAILED',error});return null;});
  }
  const timer=setInterval(()=>{if(stopped)return;try{engine.renew();engine.watchdog();}catch(error){stopped=true;recordFailure({step:'local.renewal_or_watchdog',code:error.code||'LOCAL_PERSISTENCE_FAILURE',error});}},1000);
  timer.unref();server.listen(Number(env.PORT||3019),'127.0.0.1');
  async function close(){stopped=true;clearInterval(timer);(await feed)?.();await new Promise(resolve=>server.close(resolve));try{engine.close();}catch(error){if(error.code!=='LOCAL_WRITER_FENCED')throw error;}}
  return {server,engine,close,health,get lastFailure(){return lastFailure;}};
}
if(require.main===module){process.umask(0o077);const runner=startIndependentPaperRunner();process.once('SIGTERM',()=>{void runner.close();});process.once('SIGINT',()=>{void runner.close();});}
module.exports={startIndependentPaperRunner};
