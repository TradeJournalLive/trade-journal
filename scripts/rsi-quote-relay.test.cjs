'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createQuoteReceiver,createQuoteSender,signature}=require('./rsi-quote-relay.cjs');
const secret='ab'.repeat(32),now=Date.parse('2026-12-02T05:30:00.000Z');
const tick={at:new Date(now).toISOString(),indexAt:new Date(now).toISOString(),spot:25600,chain:[]};

test('only signed fresh snapshots enter the RSI worker',async()=>{
  const received=[];
  const receive=createQuoteReceiver({secret,clock:()=>now,onTick:value=>received.push(value)});
  const send=(value,signer=secret,digest)=>{
    const body=Buffer.from(JSON.stringify(value));
    const req=Object.assign(Readable.from([body]),{url:'/internal/rsi/quotes',method:'POST',headers:{'x-rsi-quote-signature':digest||signature(signer,body)}});
    const res={setHeader(){},end(){}};
    return receive(req,res).then(()=>res.statusCode);
  };
  assert.equal(await send(tick,'cd'.repeat(32)),401);
  assert.equal(await send({...tick,spot:1},secret,signature(secret,JSON.stringify(tick))),401);
  assert.equal(await send({...tick,at:new Date(now-5001).toISOString()}),422);
  assert.equal(await send({...tick,at:new Date(now+1).toISOString()}),422);
  assert.equal(await send({...tick,indexAt:new Date(now-5001).toISOString()}),422);
  assert.equal(await send(tick),204);
  assert.equal(await send(tick),409);
  assert.deepEqual(received,[tick]);
});

test('publisher does not queue ticks or block when receiver fails',async()=>{
  const errors=[];
  let reject;
  const publish=createQuoteSender({origin:'https://quotes.example.invalid/',secret,clock:()=>now,onError:code=>errors.push(code),fetcher:()=>new Promise((_,fail)=>{reject=fail;})});
  assert.equal(publish(tick),true);
  assert.equal(publish(tick),false);
  await Promise.resolve();
  reject(Error('network unavailable'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(errors,['RSI_QUOTE_RELAY_UNAVAILABLE']);
  assert.equal(publish({...tick,at:new Date(now-6000).toISOString()}),false);
});
