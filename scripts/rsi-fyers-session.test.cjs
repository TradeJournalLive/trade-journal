'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readSession,startSessionFeed,requireFreshRsiQuotes}=require('./rsi-fyers-session.cjs');
const key='ab'.repeat(32);
const session={appId:'ABCDE-100',accessToken:'fixture-token'};

test('arming rejects missing, stale and future quotes',()=>{
  const now=Date.parse('2026-12-02T05:00:00Z');
  const at=offset=>new Date(now+offset).toISOString();
  for(const value of [null,at(-5001),at(1)])assert.throws(()=>requireFreshRsiQuotes(value,now),/RSI_FRESH_QUOTES_REQUIRED/);
  assert.doesNotThrow(()=>requireFreshRsiQuotes(at(-5000),now));
});

test('session fetch is fixed to the panel and rejects non-data apps or invalid tokens',async()=>{
  assert.deepEqual(await readSession(key,async (url,init)=>{
    assert.equal(url,'https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/session');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer '+key);
    return Response.json(session);
  }),session);
  await assert.rejects(readSession(key,async()=>Response.json({...session,appId:'ABCDE-200'})),/RSI_SESSION_INVALID/);
  await assert.rejects(readSession(key,async()=>Response.json({}, {status:409})),/RSI_SESSION_HTTP_409/);
});

test('uses isolated feed process and ignores messages after shutdown',async()=>{
  const child=new EventEmitter(),ticks=[];
  child.send=(message,cb)=>{assert.deepEqual(message.session,session);cb();};
  child.kill=()=>{child.killed=true;};
  const close=startSessionFeed({key,directory:'/fixture',onTick:tick=>ticks.push(tick),
    onError:()=>assert.fail('unexpected feed error'),fetcher:async()=>Response.json(session),spawn:(_file,_args,options)=>{
      assert.equal(options.env.RSI_FYERS_WORKER_KEY,undefined);
      return child;
    }});
  await new Promise(resolve=>setImmediate(resolve));
  child.emit('message',{tick:{spot:25600}});
  close();
  child.emit('message',{tick:{spot:123}});
  assert.equal(child.killed,true);
  assert.deepEqual(ticks,[{spot:25600}]);
});

test('reports safe feed details without replacing a terminal failure on exit',async()=>{
  const child=new EventEmitter(),failures=[];
  child.send=(_message,cb)=>cb();child.kill=()=>{child.killed=true;};
  const close=startSessionFeed({key,directory:'/fixture',onTick:()=>{},onError:value=>failures.push(value),
    fetcher:async()=>Response.json(session),spawn:()=>child});
  try{
    await new Promise(resolve=>setImmediate(resolve));
    child.emit('message',{failure:{step:'feed.connection',code:'FYERS_SOCKET_CLOSED'}});
    child.emit('message',{failure:{step:'feed.connection',code:'private error: fixture-token'}});
    child.emit('message',{failure:{step:'feed.start',code:'-15'},terminal:true});
    child.emit('exit',1);
    assert.deepEqual(failures,[
      {step:'feed.connection',code:'FYERS_SOCKET_CLOSED'},
      {step:'feed.connection',code:'RSI_SESSION_FEED_FAILED'},
      {step:'feed.start',code:'FYERS_INVALID_ACCESS_TOKEN'}
    ]);
  }finally{close();}
});
