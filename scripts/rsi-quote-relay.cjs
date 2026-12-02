'use strict';
const {createHmac,timingSafeEqual}=require('node:crypto');

const MAX_BYTES=256*1024;
const MAX_AGE=5000;
const ROUTE='/internal/rsi/quotes';
const signature=(secret,body)=>createHmac('sha256',secret).update('rsi-quotes-v1\n').update(body).digest('hex');
const goodSecret=value=>typeof value==='string'&&/^[0-9a-f]{64}$/i.test(value);

function createQuoteReceiver({secret,onTick,clock=Date.now}){
  if(!goodSecret(secret))throw Error('INVALID_RSI_QUOTE_RELAY_SECRET');
  let lastAt=-Infinity;
  return async function receive(req,res){
    if(req.url!==ROUTE||req.method!=='POST')return false;
    const finish=code=>{res.statusCode=code;res.setHeader('Cache-Control','no-store');res.end();return true;};
    const provided=req.headers['x-rsi-quote-signature'];
    if(typeof provided!=='string'||!/^[0-9a-f]{64}$/.test(provided))return finish(401);
    const parts=[];let size=0;
    for await(const part of req){size+=part.length;if(size>MAX_BYTES)return finish(413);parts.push(part);}
    const body=Buffer.concat(parts);
    if(!timingSafeEqual(Buffer.from(provided,'hex'),Buffer.from(signature(secret,body),'hex')))return finish(401);
    let tick;try{tick=JSON.parse(body);}catch{return finish(422);}
    const now=clock(),at=Date.parse(tick?.at),indexAt=Date.parse(tick?.indexAt);
    if(!Number.isFinite(at)||at>now||now-at>MAX_AGE||!Number.isFinite(tick.spot)||tick.spot<=0||
      !Number.isFinite(indexAt)||indexAt>at||now-indexAt>MAX_AGE||
      !Array.isArray(tick.chain)||tick.chain.length>150)return finish(422);
    if(at<=lastAt)return finish(409);
    onTick(tick);
    lastAt=at;
    return finish(204);
  };
}

function createQuoteSender({origin,secret,fetcher=fetch,onError=()=>{},clock=Date.now}){
  const url=new URL(ROUTE,origin);
  if(url.protocol!=='https:'||url.username||url.password||!goodSecret(secret))throw Error('INVALID_RSI_QUOTE_RELAY_CONFIG');
  let inFlight=false;
  return function publish(tick){
    const at=Date.parse(tick?.at),now=clock();
    if(inFlight||!Number.isFinite(at)||at>now||now-at>MAX_AGE)return false;
    const body=JSON.stringify(tick);
    if(Buffer.byteLength(body)>MAX_BYTES)return false;
    inFlight=true;
    void Promise.resolve().then(()=>fetcher(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(1500),headers:{'content-type':'application/json','x-rsi-quote-signature':signature(secret,body)},body}))
      .then(response=>{if(!response.ok&&response.status!==409)onError('RSI_QUOTE_RELAY_HTTP_'+response.status);})
      .catch(()=>onError('RSI_QUOTE_RELAY_UNAVAILABLE')).finally(()=>{inFlight=false;});
    return true;
  };
}

module.exports={createQuoteReceiver,createQuoteSender,signature};
