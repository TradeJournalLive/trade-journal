import { finishNiftyCycleTrade, startNiftyLossCycle, type NiftyCapitalReset, type NiftyLossCycle } from "./niftyLossCycle";
import { indiaVixTarget, type IndiaVixObservation } from "./niftyVixTarget";
// Versioned paper-only execution. No broker order endpoint is imported here.
export const limitRules = Object.freeze({ version: 2, capital: 1000000, start: 557, end: 890, allowance: 4, entryWaitMs: 1500 });
export type LimitQuote = { id: string; expiry: string; strike: number; side: "CE" | "PE"; lotSize: number; at: string; bid: number; ask: number; bidSize: number; askSize: number; depthAt?: string; asks?: Level[]; bids?: Level[] };
type Level = { price: number; quantity: number };
export type LimitSignal = { id: string; action: "BUY" | "SELL"; closedAt: string; receivedAt: string; high: number; low: number; interval: number };
type EntryBlock = { status: string; reason: string };
export type LimitEntryPolicy = { firstMinute: number; block: (receivedAt: string, at: string) => EntryBlock | null };
type Attempt = { contractId: string; reference: number; at: string };
type BreakoutTiming = { lateEntry?: boolean; breakoutAt?: string; breakoutDeadline?: string; breakoutTimePrecision?: "SECOND_BUCKET" | "OBSERVED_TICK" };
type Setup = LimitSignal & BreakoutTiming & { entryBlock?: EntryBlock; triggered?: boolean; attempt?: Attempt; prepared?: { contractId: string; ask: number; bid: number; at: string } };
export type RecoverySizing = { version: 1; baseLots: number; lossToRecover: number; recoveryLots: number; selectedLots: number; estimatedTargetNet: number; estimatedStopLoss: number } | { version: 2; lossToRecover: number; selectedLots: number };
export type { IndiaVixObservation } from "./niftyVixTarget";
export type LimitPosition = BreakoutTiming & { indiaVix?: IndiaVixObservation; targetCapPoints?: number; sizing?: RecoverySizing; contract: LimitQuote; signalId: string; signalClosedAt: string; receivedAt: string; openedAt: string; entry: number; stop: number; target: number; quantity: number; lots: number; ruleVersion: 2; orderType: "LIMIT"; entryLimit: number };
export type LimitTrade = LimitPosition & { exit: number; closedAt: string; reason: string; pnl: number; grossPnl: number; costs: ReturnType<typeof optionCosts>; exitLimit: number; exitOrderType?: "LIMIT" | "MARKET"; reconstruction?: import("./paperReconciliation").ReconstructionEvidence };
export type LimitState = { version: 2; startedAt: string; enabled: boolean; balance: number; nextLots: number; lossCycleFrom?: string; lossCycle?: NiftyLossCycle; capitalReset?: NiftyCapitalReset; position: LimitPosition | null; trades: LimitTrade[]; setup: Setup | null; seen: string[]; decisions: { id: string; receivedAt: string; decidedAt: string; status: string; reason: string }[]; ticks: { at: string; price: number; high?:number; low?:number }[]; pendingExit: { reason: string; limit: number } | null; emergency?: { id: string; requestedAt: string; pending: boolean; completedAt?: string }; status: string; mark: number | null; rangeFilter: boolean; interval: number };
const time = (at: string) => Date.parse(at);
const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const positive = (n: number) => Number.isFinite(n) && n > 0;
export function istSession(at: string) { const d = new Date(time(at) + 330 * 60000); return { day: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() }; }
const fresh = (at: string, now: string) => Number.isFinite(time(at)) && time(now) >= time(at) && time(now) - time(at) <= 5000;
// FYERS published NSE options rates, checked 2026-10-29. Contract-note rounding may differ.
// https://fyers.in/charges-list ; STT effective 2026-04-01.
export function optionCosts(entry: number, exit: number, quantity: number) {
  if (![entry, exit, quantity].every(positive)) throw Error("INVALID_COST_INPUT");
  const buy = entry * quantity, sell = exit * quantity, turnover = buy + sell;
  const brokerage = 40, exchange = turnover * 0.000355299, clearing = turnover * 0.00009;
  const sebi = turnover * 0.000001, ipft = turnover * 0.000000001;
  const stt = sell * 0.0015, stamp = buy * 0.00003;
  const gst = (brokerage + exchange + clearing + sebi + ipft) * 0.18;
  return { schedule: "FYERS_NSE_OPTIONS_2026_10_29", brokerage, exchange, clearing, sebi, ipft, stt, stamp, gst, total: round(brokerage + exchange + clearing + sebi + ipft + stt + stamp + gst) };
}
// Reporting and execution share this calculation. Losses are never added twice;
// the existing progression is a floor, not a replacement or a recovery promise.
export function recoverySizing(s: Pick<LimitState,"balance"|"nextLots"|"trades">, entry: number, lotSize: number, maxEntry=entry): RecoverySizing | null {
  if(![entry,maxEntry].every(positive)||maxEntry<entry||!Number.isSafeInteger(lotSize)||lotSize<1||!Number.isSafeInteger(s.nextLots)||s.nextLots<1||!Number.isFinite(s.balance))return null;
  if([entry,maxEntry].some(price=>round(price-Math.min(20,price*.25))<=0))return null;
  const last=s.trades.at(-1)?.pnl??0;
  if(!Number.isFinite(last))return null;
  const lossToRecover=round(Math.max(0,limitRules.capital-s.balance,-last));
  const maxLots=Math.floor(Number.MAX_SAFE_INTEGER/(lotSize*Math.max(1,maxEntry+100)));
  const net=(lots:number,price:number)=>{const target=round(price+Math.min(100,price)),quantity=lots*lotSize;return round((target-price)*quantity-optionCosts(price,target,quantity).total);};
  // Actual depth fills can lie anywhere between the current ask and the limit.
  const worstNet=(lots:number)=>Math.min(net(lots,entry),net(lots,maxEntry));
  if(s.nextLots>maxLots)return null;
  let recoveryLots=1;
  if(lossToRecover>0){
    if(worstNet(maxLots)<lossToRecover)return null;
    let low=1,high=maxLots;
    while(low<high){const mid=low+Math.floor((high-low)/2);if(worstNet(mid)>=lossToRecover)high=mid;else low=mid+1;}
    recoveryLots=low;
  }
  const selectedLots=Math.max(s.nextLots,recoveryLots),quantity=selectedLots*lotSize;
  const stopLoss=(price:number)=>{const stop=round(price-Math.min(20,price*.25));return round((price-stop)*quantity+optionCosts(price,stop,quantity).total);};
  return {version:1,baseLots:s.nextLots,lossToRecover,recoveryLots,selectedLots,estimatedTargetNet:worstNet(selectedLots),estimatedStopLoss:Math.max(stopLoss(entry),stopLoss(maxEntry))};
}
export function newLimitState(at: string, interval: number, rangeFilter: boolean, enabled: boolean): LimitState {
  return { version: 2, startedAt: at, enabled, balance: limitRules.capital, nextLots: 1, position: null, trades: [], setup: null, seen: [], decisions: [], ticks: [], pendingExit: null, status: enabled ? "WAITING_FOR_SIGNAL" : "DISABLED", mark: null, rangeFilter, interval };
}
export function requestNiftyEmergency(previous: LimitState, id: string, at: string): LimitState {
  const s=structuredClone(previous),key=`emergency:${id}`;
  if(s.seen.includes(key))return s;
  if(s.setup)decision(s,s.setup,at,"CANCELLED_EMERGENCY","Emergency stop cancelled this pending setup.");
  s.seen.push(key);s.enabled=false;s.setup=null;s.pendingExit=null;
  s.emergency={id,requestedAt:at,pending:Boolean(s.position),...(!s.position?{completedAt:at}:{})};
  s.status=s.position?"EMERGENCY_MARKET_EXIT_PENDING":"EMERGENCY_STOPPED";
  return s;
}
export function canArmNifty(s:LimitState,controlAt:string){
  return !s.emergency || (!s.emergency.pending&&Boolean(s.emergency.completedAt)&&time(controlAt)>time(s.emergency.completedAt!));
}
export function limitFill(q: LimitQuote, quantity: number, side: "BUY" | "SELL", limit: number, at: string) {
  if (!fresh(q.at, at) || !positive(q.bid) || q.ask < q.bid || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
  const buy = side === "BUY", best = buy ? q.ask : q.bid;
  const depth = q.depthAt && fresh(q.depthAt, at) ? buy ? q.asks : q.bids : undefined;
  const levels = depth?.length ? [...depth].sort((a,b) => buy ? a.price-b.price : b.price-a.price) : [{ price: best, quantity: buy ? q.askSize : q.bidSize }];
  if (levels[0]?.price !== best || new Set(levels.map(l=>l.price)).size !== levels.length) return null;
  let remaining = quantity, total = 0;
  const fills: Level[] = [];
  for (const l of levels) {
    if (!positive(l.price) || !Number.isSafeInteger(l.quantity) || l.quantity <= 0) return null;
    if (buy ? l.price > limit : l.price < limit) break;
    const take = Math.min(remaining,l.quantity); fills.push({price:l.price,quantity:take});total += take*l.price;remaining -= take;
    if (!remaining) return { price: total/quantity, fills, orderType: "LIMIT" as const, limit };
  }
  return null; // Paper FOK: never invent a partial fill or missing depth.
}
export function atmContract(spot: number, side: "CE" | "PE", chain: LimitQuote[], at: string) {
  const expiry = chain.filter(q=>q.expiry>=istSession(at).day).map(q=>q.expiry).sort()[0];
  const strikes = [...new Set(chain.filter(q=>q.expiry===expiry&&positive(q.strike)).map(q=>q.strike))].sort((a,b)=>a-b);
  const atm = strikes.reduce((best,k)=>Math.abs(k-spot)<Math.abs(best-spot)?k:best,strikes[0]);
  return chain.find(q=>q.expiry===expiry&&q.strike===atm&&q.side===side&&fresh(q.at,at)&&positive(q.bid)&&q.ask>=q.bid&&Number.isSafeInteger(q.lotSize)&&q.lotSize>0) ?? null;
}
function decision(s: LimitState, signal: LimitSignal, at: string, status: string, reason: string) {
  const d = { id:signal.id,receivedAt:signal.receivedAt,decidedAt:at,status,reason };
  const index=s.decisions.findIndex(v=>v.id===signal.id);if(index<0)s.decisions.push(d);else s.decisions[index]=d;
  s.status=status;
}
function eligible(s: LimitState, setup: LimitSignal, at: string, entryPolicy?: LimitEntryPolicy) {
  const session=istSession(at);
  return session.day===istSession(setup.closedAt).day && session.minute>=(entryPolicy?.firstMinute??limitRules.start) && session.minute<limitRules.end
    && time(at)>=time(setup.closedAt) && time(at)-time(setup.closedAt)<10*setup.interval*60000;
}
export function receiveLimitSignal(previous: LimitState, signal: LimitSignal, processedAt=signal.receivedAt, breakoutGraceMs=0, allowLateEntry=false, entryPolicy?: LimitEntryPolicy): LimitState {
  // Webhook receipt and worker processing are different clocks. Prices captured
  // between them must be checked against processing time, not rejected as future.
  const s=structuredClone(previous),at=processedAt;
  if(s.seen.includes(signal.id))return s;
  s.seen.push(signal.id);
  if(![signal.high,signal.low].every(positive)||signal.high<signal.low||!["BUY","SELL"].includes(signal.action)||signal.interval!==s.interval||!Number.isFinite(time(signal.closedAt))||!Number.isFinite(time(signal.receivedAt))||!Number.isFinite(time(at))||time(signal.closedAt)>time(signal.receivedAt)||time(at)<time(signal.receivedAt)) {
    decision(s,signal,at,"INVALID_SIGNAL","Invalid confirmed signal candle.");return s;
  }
  if(time(signal.closedAt)<time(s.startedAt)||!eligible(s,signal,at,entryPolicy)){decision(s,signal,at,"SETUP_EXPIRED","Signal predates this rule session or its ten-candle/session window expired.");return s;}
  if(s.rangeFilter&&signal.high-signal.low>35){decision(s,signal,at,"CANDLE_RANGE_EXCEEDED","Signal index candle exceeds 35 points.");return s;}
  if(!s.enabled){decision(s,signal,at,"DISABLED","Entries are switched off.");return s;}
  const side=signal.action==="BUY"?"CE":"PE",entryBlock=entryPolicy?.block(signal.receivedAt,at);
  if(entryBlock&&(!s.position||s.position.contract.side===side)){decision(s,signal,at,entryBlock.status,entryBlock.reason);return s;}
  const setup=entryBlock?{...signal,entryBlock}:signal;
  if(s.setup)decision(s,s.setup,at,"SUPERSEDED","A newer confirmed signal replaced this setup.");
  s.setup=null;
  if(s.position?.contract.side===side){decision(s,signal,at,"ALREADY_OPEN","The same option side is already open.");return s;}
  const history=s.ticks.filter(t=>time(t.at)>=time(signal.closedAt)&&time(t.at)<=time(at));
  const broken=(price:number)=>signal.action==="BUY"?price>signal.high:price<signal.low;
  const firstBreak=history.findIndex(t=>signal.action==="BUY"?(t.high??t.price)>signal.high:(t.low??t.price)<signal.low);
  if(firstBreak>=0&&breakoutGraceMs!==20000&&!allowLateEntry) {
    decision(s,signal,at,"MISSED_BREAKOUT","The signal level already broke before alert processing; wait for the next signal.");return s;
  }
  const last=s.ticks.at(-1);
  if(!last||!fresh(last.at,at)||time(last.at)<time(signal.closedAt)) {
    decision(s,signal,at,"UNVERIFIABLE_BREAKOUT_HISTORY","No fresh index observation establishes an unbroken level at alert processing.");return s;
  }
  if(firstBreak>=0){
    const baseline=s.ticks.filter(t=>time(t.at)<time(signal.closedAt)).at(-1);
    let previousAt=time(signal.closedAt);
    const gap=history.some(t=>{const missing=time(t.at)-previousAt>5000;previousAt=time(t.at);return missing;});
    if(!baseline||time(signal.closedAt)-time(baseline.at)>5000||broken(baseline.price)||gap){
      decision(s,signal,at,"UNVERIFIABLE_BREAKOUT_HISTORY","Cannot verify the first breakout inside the grace window from continuous observed index history.");return s;
    }
    // Older history is compacted per second. Use the bucket START, not its last
    // timestamp, so compaction can never extend a 20-second grace by almost 1s.
    const breakoutMs=Math.max(time(signal.closedAt),Math.floor(time(history[firstBreak].at)/1000)*1000);
    const deadline=allowLateEntry?time(signal.closedAt)+10*signal.interval*60000:breakoutMs+breakoutGraceMs;
    if(time(at)>deadline){decision(s,signal,at,"MISSED_BREAKOUT","The first observed breakout is older than the 20-second entry grace; wait for the next signal.");return s;}
    const reversed=!broken(history[firstBreak].price)||history.slice(firstBreak+1).some(t=>signal.action==="BUY"?(t.low??t.price)<=signal.high:(t.high??t.price)>=signal.low);
    if((!broken(last.price)||reversed)&&!allowLateEntry){decision(s,signal,at,"BREAKOUT_REVERSED","The observed index returned inside the signal level after the first breakout; no re-cross entry.");return s;}
    if(!broken(last.price)&&allowLateEntry){s.setup={...setup,triggered:false};decision(s,signal,at,"WAITING_FOR_INDEX_RECROSS","Index returned inside the signal level; waiting for a fresh cross within the original ten-candle/session window.");return s;}
    s.setup={...setup,triggered:true,...(allowLateEntry?{lateEntry:true}:{}),breakoutAt:new Date(breakoutMs).toISOString(),breakoutDeadline:new Date(deadline).toISOString(),breakoutTimePrecision:"SECOND_BUCKET"};
    decision(s,signal,at,entryBlock?"EXIT_ONLY_BREAKOUT":allowLateEntry?"LATE_ENTRY_PENDING":"BREAKOUT_GRACE_ACTIVE",entryBlock?"Verified opposite breakout; exit only. "+entryBlock.reason:allowLateEntry?"Verified earlier breakout; use the current option ask + ₹4 limit (late entry), inside the ten-candle/session window.":`Breakout verified within 20 seconds; current-premium limit entry must fill by ${s.setup.breakoutDeadline}.`);return s;
  }
  s.setup=setup;decision(s,signal,at,entryBlock?"EXIT_ONLY_WAITING_FOR_BREAKOUT":"WAITING_FOR_INDEX_BREAK",entryBlock?"An opposite breakout can close the open position only. "+entryBlock.reason:"Prepared ATM side; waiting for the confirmed signal high/low breakout within ten candles.");return s;
}
export function observeLimitIndex(ticks: LimitState["ticks"], at: string, spot: number): LimitState["ticks"] {
  const last=ticks.at(-1);
  if(!positive(spot)||!Number.isFinite(time(at))||(last&&time(at)<=time(last.at)))return ticks;
  const next=last&&Math.floor(time(last.at)/1000)===Math.floor(time(at)/1000)
    ? [...ticks.slice(0,-1),{at,price:spot,high:Math.max(last.high??last.price,spot),low:Math.min(last.low??last.price,spot)}]
    : [...ticks,{at,price:spot,high:spot,low:spot}];
  return next.filter(t=>time(at)-time(t.at)<=35*60000);
}
export function markLimitPaper(previous: LimitState, tick: { at: string; spot: number; chain: LimitQuote[]; indiaVix?: IndiaVixObservation; useIndiaVixTarget?: boolean }, breakoutGraceMs=0, allowLateEntry=false, entryPolicy?: LimitEntryPolicy): LimitState {
  const s=structuredClone(previous),at=tick.at,session=istSession(at),last=s.ticks.at(-1);
  if(!positive(tick.spot)||!Number.isFinite(time(at))||(last&&time(at)<=time(last.at)))return s;
  startNiftyLossCycle(s,at);
  // Bound checkpoint size without losing an intra-second pre-delivery breakout.
  if(!s.emergency?.pending)s.ticks=observeLimitIndex(s.ticks,at,tick.spot);
  else s.ticks=s.ticks.filter(t=>time(at)-time(t.at)<=35*60000);
  let setup=s.setup;
  if(allowLateEntry&&setup?.triggered&&setup.breakoutAt){
    if(time(at)-time(setup.breakoutAt)>20000)setup.lateEntry=true;
    setup.breakoutDeadline=new Date(time(setup.closedAt)+10*setup.interval*60000).toISOString();
  }
  if(breakoutGraceMs===20000&&setup?.triggered&&!setup.breakoutDeadline){decision(s,setup,at,"UNVERIFIABLE_BREAKOUT_HISTORY","Pending breakout has no saved grace deadline; wait for the next signal.");s.setup=null;setup=null;}
  if(setup&&!eligible(s,setup,at,entryPolicy)){decision(s,setup,at,"SETUP_EXPIRED","No fill inside the ten-candle/session window.");s.setup=null;setup=null;}
  if(setup?.breakoutDeadline&&time(at)>time(setup.breakoutDeadline)){decision(s,setup,at,"BREAKOUT_GRACE_EXPIRED","No complete limit entry inside the 20-second breakout grace.");s.setup=null;setup=null;}
  const entryBlock=setup&&(setup.entryBlock??entryPolicy?.block(setup.receivedAt,at));
  // Keep a blocked setup only while it can close an existing opposite position.
  if(setup&&entryBlock&&!s.position){decision(s,setup,at,entryBlock.status,entryBlock.reason);s.setup=null;setup=null;}
  if(setup&&!setup.triggered&&!entryBlock){
    const q=atmContract(tick.spot,setup.action==="BUY"?"CE":"PE",tick.chain,at);
    if(q)setup.prepared={contractId:q.id,ask:q.ask,bid:q.bid,at};
  }
  if(setup&&!setup.triggered&&last&&fresh(last.at,at)) {
    if(setup.action==="BUY"?last.price<=setup.high&&tick.spot>setup.high:last.price>=setup.low&&tick.spot<setup.low){
      setup.triggered=true;
      if(breakoutGraceMs===20000){setup.breakoutAt=at;setup.breakoutDeadline=new Date(time(at)+breakoutGraceMs).toISOString();setup.breakoutTimePrecision="OBSERVED_TICK";}
    }
  }
  if(breakoutGraceMs===20000&&setup?.triggered&&(setup.action==="BUY"?tick.spot<=setup.high:tick.spot>=setup.low)){
    if(allowLateEntry){
      setup.triggered=false;delete setup.attempt;delete setup.breakoutAt;delete setup.breakoutDeadline;delete setup.breakoutTimePrecision;
      decision(s,setup,at,"WAITING_FOR_INDEX_RECROSS","Index returned inside the signal level; waiting for a fresh cross within the original ten-candle/session window.");
    }else{decision(s,setup,at,"BREAKOUT_REVERSED","Index returned inside the signal level before the grace entry.");s.setup=null;setup=null;}
  }
  const p=s.position;
  if(p){
    const q=tick.chain.find(q=>q.id===p.contract.id&&fresh(q.at,at));s.mark=q?.bid??null;
    const opposite=setup?.triggered&&(setup.action==="BUY"?"CE":"PE")!==p.contract.side;
    const emergency=s.emergency?.pending===true;
    const reason=emergency?"EMERGENCY_MARKET_EXIT":session.day!==istSession(p.openedAt).day||session.minute>=limitRules.end?"TIME_EXIT":q&&q.bid<=p.stop?"PREMIUM_SL":q&&q.bid>=p.target?"PREMIUM_TARGET":opposite?"OPPOSITE_BREAKOUT":null;
    if(reason&&q&&!s.pendingExit)s.pendingExit={reason,limit:Math.max(0.05,round(q.bid-limitRules.allowance))};
    if(s.pendingExit&&q){
      const fill=limitFill(q,p.quantity,"SELL",emergency?0.05:s.pendingExit.limit,at);
      if(fill){
        const costs=optionCosts(p.entry,fill.price,p.quantity),grossPnl=(fill.price-p.entry)*p.quantity,pnl=round(grossPnl-costs.total);
        const trade:LimitTrade={...p,exit:fill.price,closedAt:at,reason:emergency?"EMERGENCY_MARKET_EXIT":s.pendingExit.reason,pnl,grossPnl,costs,exitLimit:emergency?0:s.pendingExit.limit,exitOrderType:emergency?"MARKET":"LIMIT"};
        s.trades.push(trade);s.balance=round(s.balance+pnl);
        const cumulative=round(s.balance-limitRules.capital);
        if(s.lossCycle) finishNiftyCycleTrade(s,pnl,trade.reason);
        else s.nextLots=pnl>0&&cumulative>0?1:p.lots+1;
        s.position=null;s.pendingExit=null;s.mark=null;s.status="WAITING_FOR_SIGNAL";
        startNiftyLossCycle(s,at);
      }else s.status=emergency?"EMERGENCY_MARKET_EXIT_PENDING":"EXIT_LIMIT_UNFILLED";
    }
  }
  setup=s.setup;
  if(setup&&entryBlock&&!s.position){decision(s,setup,at,entryBlock.status,entryBlock.reason);s.setup=null;setup=null;}
  if(!s.position&&s.enabled&&setup?.triggered&&eligible(s,setup,at,entryPolicy)){
    if(setup.action==="BUY"?tick.spot<=setup.high:tick.spot>=setup.low){decision(s,setup,at,"BREAKOUT_REVERSED","Index returned inside the signal level before a complete limit fill.");s.setup=null;return s;}
    const contract=setup.attempt?tick.chain.find(q=>q.id===setup!.attempt!.contractId&&fresh(q.at,at)):atmContract(tick.spot,setup.action==="BUY"?"CE":"PE",tick.chain,at);
    if(!contract){
      if(breakoutGraceMs===20000&&setup.breakoutDeadline){decision(s,setup,at,"WAITING_FOR_FRESH_ATM_QUOTE","Breakout grace is active; waiting for a fresh nearest-weekly ATM quote before its original deadline.");return s;}
      decision(s,setup,at,"MISSING_FRESH_ATM_QUOTE","No fresh nearest-weekly ATM premium is available.");s.setup=null;return s;
    }
    setup.attempt??={contractId:contract.id,reference:contract.ask,at};
    const limit=round(setup.attempt.reference+limitRules.allowance);
    if(contract.ask>limit){
      if(time(at)-time(setup.attempt.at)>=limitRules.entryWaitMs){decision(s,setup,at,"ENTRY_LIMIT_UNFILLED","Current ask exceeds the original ask + ₹4 limit; no fill assumed.");s.setup=null;}
      return s;
    }
    const sizing: RecoverySizing | null = s.lossCycle ? { version: 2, lossToRecover: s.lossCycle.loss, selectedLots: s.nextLots } : recoverySizing(s,contract.ask,contract.lotSize,limit);
    if(!sizing){decision(s,setup,at,"INVALID_RECOVERY_SIZING","Cannot calculate a valid whole-lot recovery position from verified account and premium data.");s.setup=null;return s;}
    const lots=sizing.selectedLots,quantity=lots*contract.lotSize;
    const sizeReason=sizing.version===2?`Cycle loss left ₹${sizing.lossToRecover.toFixed(2)}; next size ${lots} lot(s).`:`Sizing: max(base ${sizing.baseLots}, recovery ${sizing.recoveryLots}); loss to recover ₹${sizing.lossToRecover.toFixed(2)}; estimated target net ₹${sizing.estimatedTargetNet.toFixed(2)}.`;
    if(contract.ask*quantity+20>s.balance){decision(s,setup,at,"INSUFFICIENT_VIRTUAL_CAPITAL",`${sizeReason} Available virtual cash cannot fund the premium.`);s.setup=null;return s;}
    const fill=limitFill(contract,quantity,"BUY",limit,at);
    if(fill){
      if(fill.price*quantity+20>s.balance){decision(s,setup,at,"INSUFFICIENT_VIRTUAL_CAPITAL","The full premium exceeds available virtual cash.");s.setup=null;return s;}
      const vix=indiaVixTarget(at,tick.indiaVix);
      const capPoints=tick.useIndiaVixTarget?vix.capPoints:100;
      s.position={sizing,contract,signalId:setup.id,signalClosedAt:setup.closedAt,receivedAt:setup.receivedAt,openedAt:at,entry:fill.price,stop:round(fill.price-Math.min(20,fill.price*0.25)),target:round(fill.price+Math.min(capPoints,fill.price)),quantity,lots,ruleVersion:2,orderType:"LIMIT",entryLimit:limit,...(setup.breakoutAt?{breakoutAt:setup.breakoutAt,breakoutDeadline:setup.breakoutDeadline,breakoutTimePrecision:setup.breakoutTimePrecision}:{})};
      if(vix.observation)s.position.indiaVix=vix.observation;
      if(tick.useIndiaVixTarget)s.position.targetCapPoints=capPoints;
      if(setup.lateEntry)s.position.lateEntry=true;
      s.mark=contract.bid;decision(s,setup,at,"ENTERED",`ATM ${contract.side} limit filled: ${lots} lot(s) at ₹${fill.price.toFixed(2)}, limit ₹${limit.toFixed(2)}. ${sizeReason}${setup.lateEntry?" (Entered late)":""}${setup.breakoutDeadline?` Breakout grace deadline: ${setup.breakoutDeadline}.`:""}`);s.setup=null;
    }else if(time(at)-time(setup.attempt.at)>=limitRules.entryWaitMs){decision(s,setup,at,"ENTRY_LIMIT_UNFILLED","Full observed quantity was unavailable within the original ask + ₹4 limit during the 1.5-second attempt.");s.setup=null;}
    else decision(s,setup,at,"WAITING_FOR_ENTRY_DEPTH","Bounded limit order awaiting observed quantity; no fill assumed.");
  }
  if(s.position&&!s.pendingExit)s.status="OPEN";
  if(s.emergency?.pending){
    s.emergency.pending=Boolean(s.position);
    if(!s.position)s.emergency.completedAt=at;
    s.status=s.position?"EMERGENCY_MARKET_EXIT_PENDING":"EMERGENCY_STOPPED";
  }
  return s;
}
