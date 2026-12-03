'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./independent-paper-engine.cjs');
const {projectRsiPortfolio,startRsiPortfolioReporter}=require('./rsi-portfolio-report.cjs');

function fixture(){
  const at='2026-12-03T06:45:00.000Z';
  const rules=load('niftyLimitPaper').newLimitState(at,1,false,true);
  const position={contract:{id:'NSE:NIFTYTESTCE'},signalId:'open',openedAt:at,entry:110,stop:90,target:210,lots:2,quantity:130};
  rules.position=position;rules.mark=117;
  rules.trades=[{...position,signalId:'closed',closedAt:at,exit:115,grossPnl:650,pnl:590,reason:'TIME_EXIT'}];
  return {rules,feedAt:at,review:null};
}

test('projects HAMS stats, real LTP and net paper trade details',()=>{
  const state=fixture(),contract=state.rules.position.contract.id;
  const p=projectRsiPortfolio(state,{contract,ltp:118,at:state.feedAt});
  assert.equal(p.dashboard.position.ltp,118);
  assert.equal(p.dashboard.position.mark,117);
  assert.equal(p.dashboard.cash,985700);
  assert.deepEqual(p.dashboard.winRate,{wins:1,closed:1});
  assert.equal(p.trades[0].charges,60);
  assert.equal(projectRsiPortfolio(state,{contract:'other',ltp:1,at:state.feedAt}).dashboard.position.ltp,null);
});

test('publishes the private projection and skips unchanged snapshots',async()=>{
  const state=fixture();let sends=0;
  const stop=startRsiPortfolioReporter({key:'fixture',engine:{read:()=>({state})},option:()=>null,intervalMs:10,
    request:async (url,req)=>{
      assert.equal(url,'https://trade-journal-migration.vercel.app/api/algo/rsi-kernal/portfolio');
      assert.equal(req.headers.Authorization,'Bearer fixture');
      assert.equal(JSON.parse(req.body).dashboard.position.contract,'NSE:NIFTYTESTCE');
      assert.ok(!req.body.includes('fixture'));
      sends++;
      return Response.json({stored:true});
    }});
  try{await new Promise(resolve=>setTimeout(resolve,70));assert.equal(sends,1);}finally{stop();}
});
