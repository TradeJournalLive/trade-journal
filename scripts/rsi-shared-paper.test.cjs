'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const test=require('node:test');
const {createSharedRsiPaper,strategyId}=require('./rsi-shared-paper.cjs');

test('shared quotes and a distinct signal ID drive only the RSI ledger',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rsi-shared-'));
  const start=Date.parse('2026-11-20T04:00:00Z');
  let now=start;
  const worker=createSharedRsiPaper({directory,owner:'fixture',clock:()=>now});
  const at=n=>new Date(start+n*1000).toISOString();
  const tick=(n,spot)=>{
    now=start+n*1000;
    worker.observe({at:at(n),indexAt:at(n),spot,chain:['CE','PE'].map(side=>({
      id:'NSE:NIFTY26NOV25250'+side,expiry:'2026-11-26',strike:25250,side,lotSize:65,at:at(n),bid:99,ask:100,bidSize:10000,askSize:10000,
    }))});
  };
  try{
    assert.equal(worker.read().state.rules.balance,1000000);
    assert.throws(()=>worker.setEnabled(true,'too-soon'),/RSI_FRESH_QUOTES_REQUIRED/);
    tick(0,25255);
    worker.setEnabled(true,'armed');
    const s={strategyId,id:'rsi-fixture',symbol:'NSE:NIFTY',timeframe:'1',action:'BUY',metadata:{rsiKernalPaper:{kind:'SIGNAL',closedAt:at(0),high:25260,low:25250}}};
    assert.throws(()=>worker.receive({...s,strategyId:'nifty_hams_final_3m_v1'}),/INVALID_RSI_PAPER_SIGNAL/);
    assert.equal(worker.receive(s).duplicate,false);
    assert.equal(worker.receive(s).duplicate,true);
    tick(1,25255);tick(2,25261);
    assert.equal(worker.read().state.rules.position?.contract.side,'CE');
    assert.ok(fs.readdirSync(directory).every(name=>name.startsWith('rsi-kernal.sqlite')));
  }finally{worker.close();fs.rmSync(directory,{recursive:true,force:true});}
});
