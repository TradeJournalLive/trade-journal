const {createServer}=require('node:http');
const {timingSafeEqual,createHmac}=require('node:crypto');
const deliveryCredential=secret=>createHmac('sha256',secret).update('shadow-delivery-only-v1').digest('hex');
const equal=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&timingSafeEqual(x,y);};
function createIndependentPaperHttp({engine,webhookSecret,adminToken,allowSynthetic=false,handleRequest,rsiOnly=false}){
  if(webhookSecret?.length<16||adminToken?.length<32||!webhookSecret||!adminToken)throw Error('PRIVATE_EXECUTION_CONFIGURATION_REQUIRED');
  const server=createServer(async(req,res)=>{
    const send=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
    if(handleRequest){try{if(await handleRequest(req,res))return;}catch{return send(503,{error:'Private staging request failed'});}}
    if(req.method==='GET'&&req.url==='/health')return send(200,engine.health());
    const direct=req.method==='POST'&&req.url==='/api/v1/webhooks/tradingview';
    if(!direct&&!equal(req.headers.authorization,'Bearer '+adminToken))return send(401,{error:'Unauthorized'});
    if(req.method==='GET'&&req.url==='/incidents')return send(200,{incidents:engine.store.incidents()});
    if(req.method==='GET'&&rsiOnly&&req.url==='/state/rsi-kernal')return send(200,engine.read('current'));
    if(req.method==='GET'&&rsiOnly&&req.url==='/recovery/rsi-kernal'){
      const {state}=engine.read('current');
      const queued=engine.store.pendingRecoverySignals('current').map(({signal:{id,action,closedAt,receivedAt}})=>({id,action,closedAt,receivedAt}));
      return send(200,{mode:'SHADOW',review:state.review,lastRecovery:state.lastRecovery??null,queued});
    }
    if(req.method==='GET'&&!rsiOnly&&['/state/current','/state/hams'].includes(req.url))return send(200,engine.read(req.url.split('/').at(-1)));
    const recovery=rsiOnly&&req.method==='POST'&&req.url==='/recovery/rsi-kernal';
    if(req.method!=='POST'||(!direct&&!recovery&&!['/control','/tick'].includes(req.url)))return send(404,{error:'Not found'});
    try{
      const maxBytes=recovery?1024*1024:16384;
      let size=0;const parts=[];for await(const chunk of req){size+=chunk.length;if(size>maxBytes)return send(413,{error:'Request too large'});parts.push(chunk);}
      const body=JSON.parse(Buffer.concat(parts).toString('utf8'));
      if(recovery)return send(200,{mode:'SHADOW',realOrdersEnabled:false,recovery:engine.recoverRsi(body)});
      if(direct){
        if(!equal(body.secret,body.metadata?.diagnostic===true?deliveryCredential(webhookSecret):webhookSecret))return send(401,{error:'Unauthorized'});
        if(body.metadata?.diagnostic===true){
          if(rsiOnly)return send(422,{error:'Unsupported paper strategy'});
          if(body.strategyId!=='independent_delivery_check_v1'||body.metadata.niftyPaper||body.metadata.hamsFinalPaper||body.metadata.btcPaper||body.metadata.ribbonPaper)return send(422,{error:'Invalid delivery check'});
          return send(202,{...engine.store.probe(body.signalId),mode:'SHADOW',realOrdersEnabled:false,executionComplete:false,diagnostic:true});
        }
        if(body.metadata?.rsiKernalPaper!==undefined){
          if(!rsiOnly||body.metadata.niftyPaper||body.metadata.hamsFinalPaper||body.metadata.btcPaper||body.metadata.ribbonPaper)return send(422,{error:'Unsupported paper strategy'});
          body.metadata={niftyPaper:body.metadata.rsiKernalPaper};
        }
        const strategy=body.metadata?.hamsFinalPaper?'hams':body.metadata?.niftyPaper?'current':null;
        if(!strategy)return send(422,{error:'Unsupported paper strategy'});
        const receipt=engine.signal(strategy,body);
        return send(202,{...receipt,mode:'SHADOW',realOrdersEnabled:false,executionComplete:false});
      }
      if(req.url==='/tick'){if(!allowSynthetic)return send(403,{error:'Synthetic input disabled'});engine.tick(body);return send(200,{processed:true});}
      if(rsiOnly&&body.strategy!=='rsi-kernal'||!rsiOnly&&!['current','hams'].includes(body.strategy))return send(422,{error:'Unknown strategy'});
      if(rsiOnly)body.strategy='current';
      engine.control(body.strategy,body);return send(200,{saved:true,mode:'SHADOW'});
    }catch(error){const code=error?.code||error?.message;
      if(recovery&&error instanceof SyntaxError)return send(422,{error:'INVALID_RSI_RECOVERY_JSON'});
      if(recovery&&/^(?:INVALID_)?RSI_RECOVERY_[A-Z_]+$/.test(code))return send(code.startsWith('INVALID_')?422:409,{error:code});
      return send(code==='DUPLICATE_SIGNAL_CONFLICT'?409:/INVALID|STALE|UNKNOWN/.test(code)?422:503,{error:code==='DUPLICATE_SIGNAL_CONFLICT'?'Conflicting duplicate signal':code==='LOCAL_WRITER_FENCED'?'Execution ownership unavailable':'Request could not be durably accepted. Do not assume execution.'});}
  });
  server.requestTimeout=5000;server.headersTimeout=6000;
  return server;
}
module.exports={createIndependentPaperHttp,deliveryCredential};
