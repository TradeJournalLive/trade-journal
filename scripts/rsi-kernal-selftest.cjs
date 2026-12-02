const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Readable}=require('node:stream');
const {createIndependentPaperEngine}=require('./independent-paper-engine.cjs');
const {createIndependentPaperHttp,deliveryCredential}=require('./independent-paper-http.cjs');

async function test(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rsi-kernal-'));
  const base=Date.parse('2026-11-20T04:00:00Z'),at=n=>new Date(base+n*1000).toISOString();
  let now=base;
  const clock=()=>now, strategyId='nifty_rsi_kernal_1m_v1';
  const other=createIndependentPaperEngine({file:path.join(dir,'other.sqlite'),owner:'other',clock});
  const engine=createIndependentPaperEngine({file:path.join(dir,'rsi-kernal.sqlite'),owner:'rsi',clock,rsiOnly:true,currentStrategyId:strategyId});
  const webhookSecret='fixture-webhook-secret-not-for-deploy',adminToken='fixture-admin-token-not-for-deployment';
  const server=createIndependentPaperHttp({engine,webhookSecret,adminToken,rsiOnly:true});
  try{
    const post=(url,body)=>new Promise(resolve=>{
      const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{url,method:'POST',headers:{authorization:'Bearer '+adminToken}});
      let status;
      server.emit('request',req,{writeHead(code){status=code;},end(value){resolve({status,json:()=>JSON.parse(value)});}});
    });
    const original=[other.read('current'),other.read('hams')];
    assert.equal(engine.read('current').state.rules.balance,1000000);
    assert.equal(engine.read('hams'),null);
    const probe={secret:deliveryCredential(webhookSecret),strategyId:'rsi_kernal_delivery_check_v1',signalId:'shadow-check-rsi-diagnostic-test',metadata:{diagnostic:true}};
    assert.equal((await post('/api/v1/webhooks/tradingview',probe)).status,202);
    assert.equal(engine.health().deliveryChecks.count,1);
    assert.equal(engine.health().pendingSignals,0);
    assert.equal(engine.read('current').state.rules.enabled,false);
    assert.equal((await post('/control',{strategy:'rsi-kernal',enabled:true,id:'arm-rsi'})).status,200);
    const tick=(n,spot,bid=99,ask=100)=>{
      now=base+n*1000;
      const chain=['CE','PE'].map(side=>({id:'NSE:NIFTY26NOV25250'+side,expiry:'2026-11-26',strike:25250,side,lotSize:65,at:at(n),bid,ask,bidSize:10000,askSize:10000}));
      engine.tick({at:at(n),spot,chain});
    };
    for(const [i,action,side,breakout] of [[0,'BUY','CE',25261],[4,'SELL','PE',25249]]){
      tick(i,25255);
      const payload={secret:webhookSecret,strategyId,signalId:'rsi-'+action,symbol:'NSE:NIFTY',timeframe:'1',action,automation:{mode:'PAPER',enabled:false},metadata:{niftyPaper:{kind:'SIGNAL',high:25260,low:25250,closedAt:at(i)}}};
      const webhook='/api/v1/webhooks/tradingview';
      assert.equal((await post(webhook,{...payload,secret:'wrong'})).status,401);
      assert.equal((await post(webhook,{...payload,strategyId:'nifty_hams_final_3m_v1'})).status,422);
      assert.equal((await post(webhook,{...payload,automation:{mode:'LIVE',enabled:true}})).status,422);
      assert.equal((await post(webhook,payload)).status,202);
      assert.equal((await (await post(webhook,payload)).json()).duplicate,true);
      tick(i+1,25255);tick(i+2,breakout);
      assert.equal(engine.read('current').state.rules.position?.contract.side,side);
      tick(i+3,breakout,79,80);
      assert.equal(engine.read('current').state.rules.position,null);
      assert.equal(engine.read('current').state.rules.trades.length,i/4+1);
    }
    assert.ok(engine.read('current').state.rules.balance<1000000);
    assert.deepEqual([other.read('current'),other.read('hams')],original);
    assert.equal(engine.health().realOrdersEnabled,false);
    console.log('PASS: RSI BUY/CE and SELL/PE, stop exits, duplicate suppression, ₹10 lakh, and isolated ledgers.');
  }finally{engine.close();other.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test().catch(error=>{console.error(error);process.exitCode=1;});
