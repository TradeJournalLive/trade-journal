// Deliberately separate from cloud-worker-host.cjs. Never starts production workers.
const path=require('node:path'),crypto=require('node:crypto');
const {realpathSync}=require('node:fs');
const {homedir}=require('node:os');
const {createIndependentPaperEngine}=require('./independent-paper-engine.cjs');
const {createIndependentPaperHttp}=require('./independent-paper-http.cjs');
const {createWorkerDiagnostics}=require('./worker-diagnostics.cjs');
const {observedRequest}=require('./paper-incident-report.cjs');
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
  const rotatedWebhookSecret=rsiOnly?env.RSI_TRADINGVIEW_WEBHOOK_SECRET:undefined;
  if(rotatedWebhookSecret&&(!/^[a-f0-9]{64}$/.test(rotatedWebhookSecret)||[webhookSecret,adminToken,sessionKey].includes(rotatedWebhookSecret)))throw Error('INVALID_RSI_TRADINGVIEW_WEBHOOK_SECRET');
  const ingressSecret=rotatedWebhookSecret||webhookSecret;
  if(sessionKey&&(!rsiOnly||env.INDEPENDENT_SYNTHETIC_INPUT==='1'||!/^[a-f0-9]{64}$/.test(sessionKey)||[adminToken,webhookSecret].includes(sessionKey)))throw Error('INVALID_RSI_SESSION_CONFIGURATION');
  const directRequested=!sessionKey&&Boolean(env.INDEPENDENT_FYERS_APP_ID||env.INDEPENDENT_FYERS_TOKEN);
  const missingDirect=[!env.INDEPENDENT_FYERS_APP_ID&&'INDEPENDENT_FYERS_APP_ID',!env.INDEPENDENT_FYERS_TOKEN&&'INDEPENDENT_FYERS_TOKEN'].filter(Boolean);
  const directError=directRequested&&(env.INDEPENDENT_SYNTHETIC_INPUT==='1'?'SYNTHETIC_INPUT_CONFLICT':missingDirect.length?'COMPLETE_READ_ONLY_FEED_CONFIGURATION_REQUIRED':null);
  if(directError&&!rsiOnly)throw Error('COMPLETE_READ_ONLY_FEED_CONFIGURATION_REQUIRED');
  const directFeed=directRequested&&!directError;
  const engine=createIndependentPaperEngine({file,owner:crypto.createHash('sha256').update(webhookSecret).digest('hex'),currentStrategyId:rsiOnly?'nifty_rsi_kernal_1m_v1':env.INDEPENDENT_CURRENT_STRATEGY_ID||'nifty_paper_feed_v1',rsiOnly});
  let stopped=false,lastFailure=null,lastTickAt=null,tickCount=0,maxTickMs=0;
  let feedBootstrap=directError?'CONFIGURATION_INCOMPLETE':'NOT_CONFIGURED';
  let optionQuotes={freshCalls:0,freshPuts:0,checkedAt:null},latestChain=[],latestTick;
  const onTick=tick=>{
    if(stopped)return;
    const start=performance.now();
    engine.tick(tick);
    maxTickMs=Math.max(maxTickMs,performance.now()-start);
    lastTickAt=tick.at;tickCount++;
    if(!rsiOnly)return;
    latestTick=tick;
    latestChain=tick.chain||[];
    const now=Date.now();
    let freshCalls=0,freshPuts=0;
    for(const quote of tick.chain||[]){
      const age=now-Date.parse(quote.at);
      if(!Number.isFinite(age)||age<0||age>5000||!(quote.bid>0&&Number.isFinite(quote.ask)&&quote.ask>=quote.bid))continue;
      if(quote.side==='CE')freshCalls++;
      if(quote.side==='PE')freshPuts++;
    }
    optionQuotes={freshCalls,freshPuts,checkedAt:new Date(now).toISOString()};
  };
  const diagnostics=createWorkerDiagnostics({emit:value=>console.error(JSON.stringify(value)),storagePath:path.dirname(file),secrets:()=>[webhookSecret,rotatedWebhookSecret,adminToken,sessionKey,env.RSI_QUOTE_RELAY_SECRET,env.INDEPENDENT_FYERS_TOKEN,env.INDEPENDENT_FYERS_SECRET,env.INDEPENDENT_STAGE_ADMIN_PASSWORD],context:()=>({mode:'SHADOW',stopped})});
  let signalReporting='WAITING',portfolioReporting='WAITING',controlError=null;
  const controlReadiness=()=>{
    if(stopped)return 'Worker stopped';
    const saved=engine.read('current').state;
    if(saved.rules.rangeFilter!==false)return 'HAMS entry profile not loaded';
    if(saved.review)return 'Position review required';
    if(saved.rules.position)return 'Position is already open';
    const age=Date.now()-Date.parse(optionQuotes.checkedAt);
    if(!Number.isFinite(age)||age<0||age>5000||!optionQuotes.freshCalls||!optionQuotes.freshPuts)return 'Waiting for fresh call and put quotes';
    if(engine.health().pendingSignals)return 'Waiting for queued RSI signals to finish';
    const sides=new Set(engine.store.recentSignals(50).map(row=>row.action));
    if(!sides.has('BUY')||!sides.has('SELL'))return 'Waiting to verify both BUY and SELL delivery';
    return null;
  };
  const controlStatus=()=>{
    const reason=controlReadiness();
    return {available:Boolean(sessionKey),rulesProfile:engine.read('current').state.rules.rangeFilter===false?'HAMS_LIMIT_1M':'LEGACY',canEnable:!reason,reason,error:controlError};
  };
  const health=()=>({...engine.health(),runnerStatus:stopped?'EXECUTION_STOPPED':'RUNNING',lastFailure,...(rsiOnly?{signalReporting,portfolioReporting,paperControl:controlStatus(),webhookCredentialSource:rotatedWebhookSecret?'RSI_TRADINGVIEW_WEBHOOK_SECRET':'LEGACY'}:{}),feed:{configured:Boolean(sessionKey||directFeed),source:sessionKey?'FYERS_DIRECT_PANEL_SESSION':directRequested?'FYERS_DIRECT':'NONE',bootstrap:feedBootstrap,...(directError?{configurationError:directError,missing:missingDirect}:{}),lastTickAt,ageMs:lastTickAt?Date.now()-Date.parse(lastTickAt):null,tickCount,maxTickMs,...(rsiOnly?{optionQuotes}: {})},resources:{rssBytes:process.memoryUsage().rss},...(env.stageHealth?{staging:env.stageHealth()}:{} )});
  const server=createIndependentPaperHttp({engine:{...engine,health,
    control(strategy,change){if(stopped)throw Error('EXECUTION_STOPPED');if(rsiOnly&&change?.enabled===true){const age=Date.now()-Date.parse(lastTickAt);if(!Number.isFinite(age)||age<0||age>5000)throw Error('RSI_FRESH_QUOTES_REQUIRED');}return engine.control(strategy,change);},
    recoverRsi(command){if(stopped)throw Error('RSI_RECOVERY_WORKER_STOPPED');return engine.recoverRsi(command,latestTick);}
  },webhookSecret:ingressSecret,adminToken,allowSynthetic:!rsiOnly&&env.INDEPENDENT_SYNTHETIC_INPUT==='1',handleRequest:env.stageRoutes,rsiOnly});
  let feed;
  const recordFailure=value=>{const raw=String(value.code||'UNKNOWN'),code=/^[A-Z][A-Z0-9_]{0,99}$|^\d+$/.test(raw)?raw:'FEED_PROCESSING_FAILED';if(value.step==='feed.processing')stopped=true;const error=value.error||Object.assign(new Error(code),{code});lastFailure={at:new Date().toISOString(),step:value.step,code,error:diagnostics.errorInfo(error)};diagnostics.failure(value.step,error);};
  if(sessionKey){
    feedBootstrap='WAITING_FOR_PANEL_SESSION';
    const {startSessionFeed}=require('./rsi-fyers-session.cjs');
    const required=()=>{const r=engine.read('current').state.rules;return [r.position?.contract.id,r.setup?.attempt?.contractId,r.setup?.prepared?.contractId].filter(Boolean);};
    const stop=startSessionFeed({key:sessionKey,directory:path.dirname(file),required,onTick:tick=>{
      if(stopped)return;
      onTick(tick);feedBootstrap='RECEIVING_QUOTES';
    },onError:failure=>{feedBootstrap='PANEL_SESSION_FEED_ERROR';recordFailure(failure);}});
    feed=Promise.resolve(stop);
  }else if(directFeed){
    feedBootstrap='STARTING';
    const {startIndependentFeed}=require('./independent-paper-feed.cjs');
    const required=()=>[...new Set((rsiOnly?['current']:['current','hams']).flatMap(s=>{const r=engine.read(s).state.rules;return [r.position?.contract.id,r.setup?.attempt?.contractId,r.setup?.prepared?.contractId].filter(Boolean);}))];
    feed=startIndependentFeed({appId:env.INDEPENDENT_FYERS_APP_ID,accessToken:env.INDEPENDENT_FYERS_TOKEN,directory:path.dirname(file),required,includeIndiaVix:rsiOnly,request:(url,init)=>observedRequest(diagnostics,'FYERS','fyers.http',url,init),onTick,onError:recordFailure}).then(stop=>{feedBootstrap='SUBSCRIPTION_STARTED';return stop;}).catch(error=>{feedBootstrap='FAILED';const code=String(error.code)==='-15'?'FYERS_INVALID_ACCESS_TOKEN':error.code||'FYERS_FEED_START_FAILED';recordFailure({step:'feed.start',code,error});return null;});
  }
  const stopReporter=rsiOnly&&sessionKey?require('./rsi-signal-report.cjs').startRsiSignalReporter({key:sessionKey,engine,onResult:code=>{signalReporting=code;}}):undefined;
  const stopPortfolio=rsiOnly&&sessionKey?require('./rsi-portfolio-report.cjs').startRsiPortfolioReporter({key:sessionKey,engine,option:id=>{const q=latestChain.find(x=>x.id===id);return q?{contract:q.id,ltp:q.ltp,at:q.ltpAt}:null;},onResult:code=>{portfolioReporting=code;}}):undefined;
  const stopControls=rsiOnly&&sessionKey?require('./rsi-paper-controls.cjs').startRsiPaperControls({key:sessionKey,engine,canEnable:()=>!controlReadiness(),onError:code=>{controlError=code;}}):undefined;
  const timer=setInterval(()=>{if(stopped)return;try{engine.renew();engine.watchdog();}catch(error){stopped=true;recordFailure({step:'local.renewal_or_watchdog',code:error.code||'LOCAL_PERSISTENCE_FAILURE',error});}},1000);
  timer.unref();server.listen(Number(env.PORT||3019),'127.0.0.1');
  async function close(){stopped=true;clearInterval(timer);stopReporter?.();stopControls?.();stopPortfolio?.();(await feed)?.();await new Promise(resolve=>server.close(resolve));try{engine.close();}catch(error){if(error.code!=='LOCAL_WRITER_FENCED')throw error;}}
  return {server,engine,close,health,get lastFailure(){return lastFailure;}};
}
if(require.main===module){process.umask(0o077);const runner=startIndependentPaperRunner();process.once('SIGTERM',()=>{void runner.close();});process.once('SIGINT',()=>{void runner.close();});}
module.exports={startIndependentPaperRunner};
