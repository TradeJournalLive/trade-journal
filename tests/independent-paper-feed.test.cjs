const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {quoteReader,startIndependentFeed}=require('../scripts/independent-paper-feed.cjs');
const base=Date.parse('2026-11-20T04:00:00Z'),INDEX='NSE:NIFTY50-INDEX';
test('read-only feed uses fresh quotes, retains missing ATM placeholders and clears every cache on reconnect',()=>{
 let now=base;const ticks=[],contracts=[{id:'ATM',strike:25250,side:'CE',expiry:'2026-11-26',lotSize:65},{id:'OTHER',strike:25300,side:'CE',expiry:'2026-11-26',lotSize:65}];
 const r=quoteReader({contracts:()=>contracts,required:()=>['ATM'],onTick:t=>ticks.push(t),clock:()=>now});
 r.receive({symbol:'OTHER',exch_feed_time:base/1000,bid_price:99,ask_price:100,bid_size:1000,ask_size:1000});r.receive({symbol:INDEX,exch_feed_time:base/1000,ltp:25251});assert.equal(ticks.length,1);assert.equal(ticks[0].chain[0].id,'ATM');assert.equal(ticks[0].chain[0].bid,0);assert.equal(ticks[0].chain[1].bid,99);
 r.clear();now+=1000;r.receive({symbol:'ATM',exch_feed_time:now/1000,bid_price:99,ask_price:100,bid_size:1000,ask_size:1000});assert.equal(ticks.length,1);r.receive({symbol:INDEX,exch_feed_time:now/1000,ltp:25251});assert.equal(ticks.length,2);assert.equal(ticks[1].chain[1].bid,0);
 now+=6000;r.receive({symbol:INDEX,exch_feed_time:now/1000-6,ltp:25251});assert.equal(ticks.length,2);
});

test('socket diagnostics distinguish no packets, stale index packets, provider errors and reconnects',async t=>{
 const socket=new EventEmitter(),subscriptions=[],ticks=[],errors=[];
 const health={},contract='NSE:FIXTURE-CE';let now=base;
 Object.assign(socket,{connect(){},subscribe(ids){subscriptions.push(ids);},close(){}});
 const row=Array(17).fill('');Object.entries({3:65,8:(base+86400000)/1000,9:contract,13:'NIFTY',15:25250,16:'CE'}).forEach(([i,value])=>{row[i]=value;});
 const stop=await startIndependentFeed({appId:'fixture',accessToken:'fixture-token',directory:'/tmp',clock:()=>now,
  request:async url=>url.includes('csv')?new Response(row.join(',')):Response.json({s:'ok',data:{optionsChain:[{option_type:'CE',symbol:contract}]}}),
  socketFactory:()=>socket,onSocketState:patch=>Object.assign(health,patch),onTick:v=>ticks.push(v),onError:v=>errors.push(v)});
 t.after(stop);
 assert.equal(health.status,'CONNECTING');assert.equal(health.lastPacketAt,undefined);
 socket.emit('connect');assert.equal(health.status,'CONNECTED');assert.deepEqual(subscriptions[0],[INDEX,contract]);
 socket.emit('message',[{symbol:INDEX,exch_feed_time:now/1000-20,ltp:25250}]);
 assert.equal(health.lastIndexPacketAt,new Date(base).toISOString());assert.equal(ticks.length,0);
 now+=1000;socket.emit('error',{code:'-15',message:'raw fixture-token'});
 socket.emit('close',{code:1006,reason:'raw fixture-token'});
 assert.equal(health.status,'CLOSED');assert.equal(health.lastErrorCode,-15);assert.equal(health.lastCloseCode,1006);
 assert.equal(errors.at(-1).code,'FYERS_SOCKET_CLOSED');assert.doesNotMatch(JSON.stringify(health),/fixture-token/);
 now+=1000;socket.emit('connect');
 socket.emit('message',{symbol:INDEX,exch_feed_time:now/1000,ltp:25250});
 assert.equal(health.status,'CONNECTED');assert.equal(health.lastErrorCode,-15);assert.equal(ticks.length,1);
});
