"use client";

import { useEffect, useState } from "react";
import type { NiftyPaperStatus } from "../lib/algo/niftyLossCycle";
import { istDay, istTime } from "../lib/algo/reportDates";

type Position = NonNullable<NiftyPaperStatus["position"]> & { openedAt: string; ltp: number | null; ltpAt: string | null };
type Trade = { id: string; contract: string; lots: number; openedAt: string; closedAt: string; entry: number; exit: number; charges: number | null; pnl: number; reason: string; reconstructed: boolean };
type Portfolio = { publishedAt: string; dashboard: Omit<NiftyPaperStatus, "position"> & { position: Position | null }; trades: Trade[] };
const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const show = (n?: number | null) => typeof n === "number" && Number.isFinite(n) ? money.format(n) : "—";
const words = (s: string) => s.toLowerCase().replaceAll("_", " ");
const fresh = (at?: string | null) => { const age = Date.now() - Date.parse(at ?? ""); return age >= 0 && age <= 20000; };

export default function RsiKernalPortfolio({ generation, positionOpen, live }: { generation: number; positionOpen?: boolean; live: boolean }) {
  const [view, setView] = useState<Portfolio | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/algo/rsi-kernal/portfolio", { cache: "no-store", signal: controller.signal }).then(async response => {
      const data = await response.json();
      if (!response.ok) throw Error(data.error || "RSI portfolio unavailable");
      if (!controller.signal.aborted) { setView(data.portfolio); setError(""); }
    }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "RSI portfolio unavailable"); });
    return () => controller.abort();
  }, [generation]);

  const d = view?.dashboard;
  const p = positionOpen === true ? d?.position : null;
  const markFresh = live && fresh(view?.publishedAt) && fresh(d?.feedAt) && !d?.reviewRequired && !error;
  const rows = [["Next entry", d?.lots == null ? "—" : `${d.lots} ${d.lots === 1 ? "lot" : "lots"}`],
    ["Loss left to recover", show(d?.cycle?.loss)], ["Session net P&L", show(d?.cycle?.net)],
    ["Available paper cash", show(d?.cash)], ["Max capital required", show(d?.maxCapitalRequired)],
    ["Win rate", d?.winRate?.closed ? `${(100 * d.winRate.wins / d.winRate.closed).toFixed(1)}%` : "—"]];
  return <div className="space-y-4">
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {d?.reviewRequired && <p role="alert" className="border-l-2 border-amber-500 pl-3 text-sm font-semibold">Unverified position needs review</p>}
    {d?.pendingExit && <p role="alert" className="text-sm text-red-700">Exit awaiting verified quote · {words(d.pendingExit)}</p>}
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-md border border-slate-200 bg-slate-50 p-3 sm:grid-cols-3 xl:grid-cols-6">
      {rows.map(([label, value]) => <div key={label}><dt className="text-xs text-slate-600">{label}</dt><dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd></div>)}
    </dl>
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 text-sm">
      <h3 className="font-semibold">Open position</h3>
      {!p && <span className="text-slate-600">{positionOpen ? "Awaiting position details" : positionOpen === false ? "No open position" : "Awaiting worker status"}</span>}
      {p && <div className="w-full space-y-1"><p className="font-medium">{p.contract} · {p.lots} lots · {p.quantity} qty{p.lateEntry ? " · Entered late" : ""}</p>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
          <span>Entry {show(p.entry)}</span><span>Stop {show(p.stop)}</span><span>Target {show(p.target)}</span><span>Capital {show(p.entry * p.quantity)}</span>
          <span>LTP {show(markFresh && fresh(p.ltpAt) ? p.ltp : null)}</span><span>Open P&amp;L {show(markFresh && p.mark != null ? (p.mark - p.entry) * p.quantity : null)}</span>
          <span>Opened · IST {istTime(p.openedAt)}</span>
        </p>{view && <p className="text-xs text-slate-500">Snapshot · {istTime(view.publishedAt)} IST</p>}</div>}
    </div>
    <details className="border-y border-slate-200"><summary className="cursor-pointer py-3 text-sm font-semibold">Closed trades</summary>
      {!view ? <p className="pb-3 text-sm text-slate-600">Awaiting trade history</p> : !view.trades.length ? <p className="pb-3 text-sm text-slate-600">No closed trades yet.</p> :
        <div className="overflow-x-auto pb-3"><table className="algo-os-table"><thead><tr><th>Contract</th><th>Lots</th><th>Entry · IST</th><th>Exit · IST</th><th>Entry price</th><th>Exit price</th><th>Charges</th><th>Net P&amp;L</th><th>Exit reason</th></tr></thead>
          <tbody>{view.trades.map(t => <tr key={`${t.id}:${t.openedAt}`}><td>{t.contract}</td><td>{t.lots}</td><td>{istDay(t.openedAt)} {istTime(t.openedAt)}</td><td>{istDay(t.closedAt)} {istTime(t.closedAt)}</td><td>{show(t.entry)}</td><td>{show(t.exit)}</td><td>{show(t.charges)}</td><td>{show(t.pnl)}{t.reconstructed ? " (estimate)" : ""}</td><td>{words(t.reason)}</td></tr>)}</tbody>
        </table></div>}
    </details>
  </div>;
}
