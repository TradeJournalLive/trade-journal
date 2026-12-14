const test=require('node:test'),assert=require('node:assert/strict');
const {load}=require('../scripts/independent-paper-engine.cjs');
const core=load('niftyLimitPaper'),{emptyHamsState}=load('hamsFinalPaper');
const {initializeHamsLimits,receiveHamsLimit,markHamsLimit}=load('hamsLimitAdapter');
const {hamsEntrySchedule}=load('hamsEntrySchedule');
const day='2026-12-08',friday='2026-12-11';
const at=(clock,date=day)=>new Date(`${date}T${clock}+05:30`).toISOString();
const add=(t,ms)=>new Date(Date.parse(t)+ms).toISOString();
const initial=()=>initializeHamsLimits({...emptyHamsState(),enabled:true},at('09:14:00'));
const signal=(receivedAt,action='BUY',closedAt=receivedAt)=>({id:`${action}:${receivedAt}`,action,receivedAt,closedAt,high:22510,low:22490,interval:3});
const quote=(at,side,bid,ask,size=650)=>({at,id:side,side,lotSize:65,strike:22500,expiry:'2026-12-15',bid,ask,bidSize:size,askSize:size});
function tick(state,at,spot=22500,bid=99,ask=100,size=650,indiaVix){
  return markHamsLimit(state,{at,spot,chain:['CE','PE'].map(s=>quote(at,s,bid,ask,size)),indiaVix});
}
function opened(when='09:58:00',p={}){
  const start=at(when);
  const s=receiveHamsLimit(tick(initial(),start),signal(start));
  return tick(s,add(start,1000),22511,p.bid??99,p.ask??100,650,p.vix?{at:start,value:p.vix}:undefined);
}

test('HAMS accepts 09:15 and each full last entry minute, using IST rather than UTC',()=>{
  for(const clock of ['09:15:00','09:59:59.900','11:01:00','12:00:00','12:30:00','13:00:00','13:00:59.900','14:00:00','14:45:59.900']){
    const when=at(clock),sig=signal(when);
    const s=receiveHamsLimit(tick(initial(),when),sig);
    const filled=tick(s,add(when,10),22511);
    assert.equal(filled.position?.signalId,sig.id,clock);
    assert.equal(filled.position.target,170,clock);
  }
  for(const clock of ['09:14:59.999','10:00:00','11:00:59.999','13:01:00','13:59:59.999','14:46:00']){
    const when=at(clock);
    const s=receiveHamsLimit(tick(initial(),when),signal(when));
    assert.equal(tick(s,add(when,10),22511).position,null,clock);
    assert.equal(s.rulesV2.setup,null,clock);
  }
});

test('the continuous midday window lets an existing setup fill across former boundaries',()=>{
  for(const [received,fill] of [['11:29:59.500','11:30:00'],['11:59:59.500','12:00:00'],['12:29:59.500','12:30:00']]){
    const when=at(received),sig=signal(when);
    const armed=receiveHamsLimit(tick(initial(),when),sig);
    const entered=tick(JSON.parse(JSON.stringify(armed)),at(fill),22511);
    assert.equal(entered.position?.signalId,sig.id);
  }
  const when=at('11:50:00');
  const expired=tick(receiveHamsLimit(tick(initial(),when),signal(when)),at('12:20:00'),22511);
  assert.equal(expired.status,'SETUP_EXPIRED');
  assert.equal(expired.position,null);
});

test('blocked receipt, delayed processing and a saved setup cannot carry into another window',()=>{
  const blocked=at('11:00:59.500'),open=at('11:01:00');
  const paused=receiveHamsLimit(tick(initial(),open),signal(blocked),open);
  assert.equal(paused.status,'OUTSIDE_ENTRY_WINDOW');
  assert.equal(tick(paused,add(open,1),22511).position,null);

  const end=at('13:00:59.500'),outside=at('13:01:00');
  const late=receiveHamsLimit(tick(initial(),outside),signal(end),outside);
  assert.equal(late.status,'ENTRY_WINDOW_EXPIRED');

  const start=at('12:59:59'),sig=signal(start);
  let s=receiveHamsLimit(tick(initial(),start),sig);
  s=tick(s,at('13:00:59.400'),22500);
  s=tick(s,at('13:00:59.500'),22511,99,100,1);
  assert.equal(s.status,'WAITING_FOR_ENTRY_DEPTH');
  const filledTooLate=tick(JSON.parse(JSON.stringify(s)),outside,22511);
  assert.equal(filledTooLate.position,null);
  assert.equal(filledTooLate.rulesV2.setup,null);
  assert.equal(filledTooLate.status,'ENTRY_WINDOW_EXPIRED');

  // No tick was received in the gap, but a restart cannot make it the same window.
  const skippedGap=tick(JSON.parse(JSON.stringify(s)),at('14:00:00'),22511);
  assert.equal(skippedGap.position,null);
  assert.equal(skippedGap.rulesV2.setup,null);
  const newSignalAt=at('14:00:01'),next=receiveHamsLimit(tick(skippedGap,newSignalAt),signal(newSignalAt));
  assert.ok(tick(next,add(newSignalAt,1000),22511).position);
});

test('Friday excludes new entries without disabling the worker or modifying virtual capital',()=>{
  for(const clock of ['09:30:00','11:05:00','12:45:00','13:00:00','14:10:00']){
    const when=at(clock,friday),s=receiveHamsLimit(tick(initial(),when),signal(when));
    const crossed=tick(s,add(when,1000),22511);
    assert.equal(s.status,'FRIDAY_NO_ENTRY');
    assert.equal(crossed.position,null);
    assert.equal(crossed.enabled,true);
    assert.equal(crossed.balance,1000000);
  }
});

test('stop, target, VIX, charges, and the scheduled time exit still work outside entry windows',()=>{
  const s=opened('09:58:00',{vix:16});
  assert.equal(s.position.stop,80);
  assert.equal(s.position.target,180);
  const gap=tick(s,at('10:00:05'));
  assert.equal(gap.position.signalId,s.position.signalId);
  for(const [when,bid,reason] of [['10:05:00',78,'PREMIUM_SL'],['13:05:00',181,'PREMIUM_TARGET'],['14:50:00',181,'TIME_EXIT']]){
    const result=tick(gap,at(when),22500,bid,bid+.5);
    assert.equal(result.position,null);
    assert.equal(result.trades.at(-1).reason,reason);
    assert.ok(result.trades.at(-1).costs.total>0);
  }
  const overnight=tick(s,at('09:15:00',friday));
  assert.equal(overnight.trades.at(-1).reason,'TIME_EXIT');
});

test('out-of-window opposite breakouts may exit but cannot reverse, even when the next window opens',()=>{
  const received=at('11:00:45'),s=tick(opened(),received);
  const opposite=receiveHamsLimit(s,signal(received,'SELL'));
  assert.equal(opposite.status,'EXIT_ONLY_WAITING_FOR_BREAKOUT');
  assert.equal(opposite.position.signalId,s.position.signalId);
  const justBefore=tick(opposite,at('11:00:59'));
  const exit=tick(justBefore,at('11:01:01'),22489);
  assert.equal(exit.trades.at(-1).reason,'OPPOSITE_BREAKOUT');
  assert.equal(exit.position,null);
  assert.equal(exit.rulesV2.setup,null);

  const permittedAt=at('13:00:59'),held=tick(opened(),permittedAt);
  const permitted=receiveHamsLimit(held,signal(permittedAt,'SELL'));
  const boundary=tick(permitted,at('13:01:00'),22489);
  assert.equal(boundary.trades.at(-1).reason,'OPPOSITE_BREAKOUT');
  assert.equal(boundary.position,null);
});

test('the shared rule engine is unchanged for strategies that do not opt in',()=>{
  for(const when of [at('10:30:00'),at('09:30:00',friday)]){
    const start=core.newLimitState(add(when,-60000),1,false,true);
    const before=core.markLimitPaper(start,{at:when,spot:22500,chain:[]});
    const armed=core.receiveLimitSignal(before,{...signal(when),interval:1});
    const next=add(when,1000);
    const entered=core.markLimitPaper(armed,{at:next,spot:22511,chain:[quote(next,'CE',99,100)]});
    assert.ok(entered.position);
  }
  assert.equal(hamsEntrySchedule.block(at('14:45:59.999'),at('14:46:00'))?.status,'ENTRY_WINDOW_EXPIRED');
});
