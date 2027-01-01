"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChartNoAxesCombined, LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import PaperAccountSummary from "../PaperAccountSummary";
import { paperCapital } from "../../lib/algo/paperCapital";
import { istDay, istTime } from "../../lib/algo/reportDates";

type Position = {contract:string; entry:number; quantity:number; stop:number; target:number};
type Summary = {
  mode:"SHADOW"; realOrdersEnabled:false; hamsOnly:true; at:number; feed:string; worker:string;
  ticks:number; lastIndex:number; spot:number|null; vix:number|null; strategy:string; review:boolean;
  initial:number; balance:number; lots:number; recovery:number; position:Position|null;
  trades:{at:string; contract:string; reason:string; pnl:number}[];
  signals:{at:string; action:string; outcome:string}[];
};
const money = new Intl.NumberFormat("en-IN",{style:"currency",currency:"INR"});
const label = (code:string) => code.replaceAll("_"," ");
const stamp = (ms:number) => new Date(ms).toLocaleString("en-IN",{timeZone:"Asia/Kolkata",hour12:false})+" IST";
const validHost = /^https:\/\/vps-[a-z0-9-]+\.vps\.ovh\.ca$/;
const action = "algo-action secondary inline-flex items-center gap-2";
const approvedServer = "1fc8b65c4647b09d2dfec9bad971d965fb2776dc5f754cd880dfe4db69ee40b7";

function valid(data:Summary) {
  return data?.mode==="SHADOW" && data.realOrdersEnabled===false && data.hamsOnly===true &&
    Number.isFinite(data.at) && Math.abs(Date.now()-data.at)<60000 &&
    [data.feed,data.worker,data.strategy].every(s=>typeof s==="string") &&
    [data.initial,data.balance,data.lots,data.recovery,data.ticks].every(Number.isFinite) &&
    typeof data.review==="boolean" && Number.isFinite(data.lastIndex) &&
    [data.spot,data.vix].every(v=>v===null||Number.isFinite(v)) &&
    (data.position===null || (typeof data.position?.contract==="string" &&
      [data.position.entry,data.position.quantity,data.position.stop,data.position.target].every(Number.isFinite))) &&
    Array.isArray(data.signals) && data.signals.length<=20 && data.signals.every(r=>
      typeof r?.action==="string" && typeof r.outcome==="string" && Number.isFinite(Date.parse(r.at))) &&
    Array.isArray(data.trades) && data.trades.length<=10 && data.trades.every(t=>
      typeof t?.contract==="string" && typeof t.reason==="string" && Number.isFinite(t.pnl) && Number.isFinite(Date.parse(t.at)));
}

export default function OvhPreview(){
  const [origin,setOrigin]=useState("");
  const [approved,setApproved]=useState("");
  useEffect(()=>{
    if(!validHost.test(origin))return;
    let active=true;
    crypto.subtle.digest("SHA-256",new TextEncoder().encode(origin)).then(bytes=>{
      const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
      if(active && digest===approvedServer)setApproved(origin);
    });
    return ()=>{active=false;};
  },[origin]);
  const [snapshot,setSnapshot]=useState<Summary|null>(null);
  const [error,setError]=useState("");
  const [waiting,setWaiting]=useState(false);
  const pending=useRef<{popup:Window; origin:string; nonce:string}|null>(null);

  function cancel(){
    pending.current?.popup.close();
    pending.current=null;
    setWaiting(false);
  }
  function clear(){cancel();setSnapshot(null);setError("");}
  useEffect(()=>{
    const host=new URLSearchParams(window.location.hash.slice(1)).get("ovh");
    if(host && validHost.test("https://"+host))setOrigin("https://"+host);
    function receive(event:MessageEvent){
      const p=pending.current;
      if(!p||event.source!==p.popup||event.origin!==p.origin||event.data?.nonce!==p.nonce)return;
      if(event.data.ready===true){
        p.popup.postMessage({nonce:p.nonce,confirm:true},p.origin);
        return;
      }
      cancel();
      if(!valid(event.data.snapshot)){
        setSnapshot(null);setError("No verified OVH paper snapshot. Check the OVH login and try again.");return;
      }
      setError("");setSnapshot(event.data.snapshot);
    }
    window.addEventListener("message",receive);
    window.addEventListener("pagehide",clear);
    return ()=>{window.removeEventListener("message",receive); window.removeEventListener("pagehide",clear);pending.current?.popup.close();};
  },[]);
  useEffect(()=>{
    if(!waiting)return;
    const timeout=setTimeout(()=>{cancel();setError("Connection timed out. Sign in on OVH and try again.");},90000);
    const timer=setInterval(()=>{if(pending.current?.popup.closed){cancel();setError("Connection cancelled.");}},1000);
    return ()=>{clearInterval(timer);clearTimeout(timeout);};
  },[waiting]);
  useEffect(()=>{
    if(!snapshot)return;
    const timer=setTimeout(()=>{clear();setError("Snapshot expired. Reconnect for current data.");},300000);
    return ()=>clearTimeout(timer);
  },[snapshot]);
  function connect(){
    if(waiting||!approved||approved!==origin){setError("Use the approved OVH server address.");return;}
    const nonce=crypto.randomUUID();
    const popup=window.open(origin+"/dashboard-preview#"+nonce,"_blank","popup,width=540,height=560");
    if(!popup){setError("Allow the OVH sign-in window, then retry.");return;}
    pending.current={popup,origin,nonce};setWaiting(true);setError("");
  }
  return <div className="min-h-screen bg-slate-50 text-slate-900">
    <header className="border-b bg-white"><div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-4">
      <div className="flex items-center gap-3"><ChartNoAxesCombined className="text-blue-700"/><strong>Trade Journal</strong>
        <span className="border-l pl-3 text-sm font-bold text-blue-700">Algo Trading</span></div>
      <span className="flex items-center gap-2 text-xs font-bold text-emerald-700"><ShieldCheck size={16}/> OVH PREVIEW · READ ONLY</span>
    </div></header>
    <main className="mx-auto max-w-6xl space-y-6 px-5 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div><h1 className="text-2xl font-bold">NIFTY HAMS Final</h1>
          <p className="mt-1 text-sm text-slate-600">3-minute signals · Paper only · {snapshot?stamp(snapshot.at):"Not connected"}</p></div>
        <div className="flex flex-wrap items-center gap-3">
          {snapshot&&<button className={action} onClick={clear}><LogOut size={16}/>Disconnect</button>}
          {waiting?<button className={action} onClick={cancel}>Cancel</button>:snapshot&&
            <button className={action} onClick={connect}><RefreshCw size={16}/>Refresh</button>}
        </div>
      </div>
      {!snapshot&&<form className="flex flex-wrap items-end gap-3 border-y py-5" onSubmit={e=>{e.preventDefault();connect();}}>
        <label className="min-w-0 flex-1 text-sm font-semibold">OVH server
          <input className="mt-2 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 font-normal" type="url" required disabled={waiting} value={origin} placeholder="https://vps-xxxxxxxx.vps.ovh.ca"
            onChange={e=>setOrigin(e.target.value.trim().replace(/\/$/,""))}/></label>
        <button disabled={waiting} className="flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">Connect OVH<ArrowUpRight size={17}/></button>
      </form>}
      {waiting&&<p role="status">Waiting for approval on OVH…</p>}
      {error&&<p role="alert" className="text-sm font-semibold text-red-700">{error}</p>}
      {snapshot&&<Results data={snapshot}/>}
    </main>
  </div>;
}

function Results({data:d}:{data:Summary}){
  const p=d.position;
  const capital=paperCapital({initial:d.initial,balance:d.balance,position:p,mark:null,fresh:false,verified:!d.review});
  return <>
    <div className="flex flex-wrap gap-x-6 gap-y-2 border-y py-3 text-sm">
      <strong>Worker: {label(d.worker)}</strong><strong className={d.feed==="STREAMING"?"text-emerald-700":"text-amber-800"}>FYERS: {label(d.feed)}</strong>
      <span>Ticks: {d.ticks}</span><span>NIFTY: {d.spot??"—"}</span><span>India VIX: {d.vix??"—"}</span>
      <span>Last index: {d.lastIndex?stamp(d.lastIndex):"—"}</span>
    </div>
    <PaperAccountSummary capital={capital}/>
    <section className="space-y-3 text-sm">
      <div className="flex flex-wrap gap-5"><strong>{label(d.strategy)}</strong><span>Next lots: {d.lots}</span><span>Loss left to recover: {money.format(d.recovery)}</span></div>
      <h2 className="text-lg font-semibold">Open position</h2>
      {p?<p>{p.contract} · Qty {p.quantity} · Entry {money.format(p.entry)} · Stop {money.format(p.stop)} · Target {money.format(p.target)}</p>:<p>No open position</p>}
    </section>
    <section><h2 className="mb-2 text-lg font-semibold">Recent signals</h2>
      {!d.signals.length?<p>No HAMS receipts</p>:<div className="overflow-x-auto"><table className="w-full text-left text-sm">
        <thead><tr><th>Received · IST</th><th>Action</th><th>Outcome</th></tr></thead>
        <tbody>{d.signals.map((r,i)=><tr className="border-t" key={i}><td className="py-3">{istDay(r.at)} {istTime(r.at)}</td><td className="pr-3 font-bold">{r.action}</td><td>{label(r.outcome)}</td></tr>)}</tbody>
      </table></div>}
    </section>
    <details className="border-y py-4"><summary className="cursor-pointer font-semibold">Recent closed trades ({d.trades.length})</summary>
      {d.trades.map((t,i)=><p key={i} className="py-2 text-sm">{istDay(t.at)} {istTime(t.at)} · {t.contract} · {label(t.reason)} · Net {money.format(t.pnl)}</p>)}
    </details>
  </>;
}
