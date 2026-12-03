"use client";

import { useEffect, useState } from "react";
import RsiKernalPortfolio from "./RsiKernalPortfolio";

type Status = {
  running: boolean;
  entriesEnabled: boolean;
  positionOpen: boolean;
  reviewRequired: boolean;
  controlsReady: boolean;
  entriesReady: boolean;
  readinessReason: string | null;
  lastQuoteAt: string | null;
  fresh: boolean;
};

export default function RsiKernalPaper() {
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<{ request: number; status: Status | null }>();
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<boolean>();
  const [controlError, setControlError] = useState("");
  const loading = result?.request !== request;
  const status = result?.status;
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/algo/rsi-kernal", { cache: "no-store", signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw Error();
        const value: Status = await res.json();
        if (!controller.signal.aborted) setResult({ request, status: value });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ request, status: null });
      });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const ist = new Date(Date.now() + 330 * 60000);
      const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
      if (document.visibilityState === "visible" && (status?.positionOpen || (ist.getUTCDay() >= 1 && ist.getUTCDay() <= 5 && minute >= 557 && minute <= 890))) {
        setRequest(i => i + 1);
      }
    }, 30000);
    return () => window.clearInterval(timer);
  }, [status?.positionOpen]);

  useEffect(() => {
    if (pending === undefined) return;
    if (status?.entriesEnabled === pending) { setPending(undefined); return; }
    const timer = window.setTimeout(() => setRequest(i => i + 1), 32000);
    return () => window.clearTimeout(timer);
  }, [pending, status?.entriesEnabled]);

  async function changeEntries(enabled: boolean) {
    setSaving(true);
    setControlError("");
    try {
      const response = await fetch("/api/algo/rsi-kernal/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
      const body = await response.json();
      if (!response.ok) throw Error(body.error || "Could not queue the RSI control.");
      setPending(enabled);
      setRequest(i => i + 1);
    } catch (error) { setControlError(error instanceof Error ? error.message : "RSI controls unavailable."); }
    finally { setSaving(false); }
  }

  return <section className="space-y-4" role="tabpanel" aria-label="RSI kernal">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="text-lg font-semibold">RSI kernal</h2><p className="text-sm text-slate-600">1-minute signals · Paper only</p></div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="algo-action secondary" disabled={loading} onClick={() => setRequest(i => i + 1)}>Refresh</button>
        {status?.controlsReady && <button type="button" className="algo-action primary" disabled={saving || (!status.entriesEnabled && (!status.entriesReady || pending === true))} onClick={() => void changeEntries(!status.entriesEnabled)}>{status.entriesEnabled ? "Pause RSI entries" : "Enable RSI paper entries"}</button>}
        {status?.controlsReady && pending === true && !status.entriesEnabled && <button type="button" className="algo-action secondary" disabled={saving} onClick={() => void changeEntries(false)}>Cancel enable request</button>}
      </div>
    </div>
    <div role="status" className="flex flex-wrap items-center gap-2 border-y border-slate-200 py-2.5 text-sm"><span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${status?.reviewRequired ? "bg-amber-500" : status?.running ? "bg-emerald-600" : "bg-slate-400"}`} /><b>{loading && !status ? "Checking worker" : !status ? "Worker status unavailable" :
      status.reviewRequired ? "Position review required" : !status.running ? "Worker stopped" :
      status.fresh ? "Worker online · live data" : "Worker online · awaiting live data"}</b></div>
    <dl className="paper-operations">
      <div><dt>Entries</dt><dd>{status ? status.entriesEnabled ? "Armed" : "Off" : "—"}</dd></div>
      <div><dt>Last quote · IST</dt><dd>{status?.lastQuoteAt ? new Date(status.lastQuoteAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—"}</dd></div>
    </dl>
    <RsiKernalPortfolio generation={request} positionOpen={status?.positionOpen} live={Boolean(status?.running && status.fresh && !status.reviewRequired)} />
    {controlError && <p className="text-sm text-red-600" role="alert">{controlError}</p>}
    {status && pending !== undefined && status.entriesEnabled !== pending && <p className="text-sm" role="status">{pending ? "Enable" : "Pause"} requested. Worker confirmation pending.</p>}
    {status?.controlsReady && !status.entriesEnabled && !status.entriesReady && status.readinessReason && <p className="text-sm" role="status">{status.readinessReason}</p>}
  </section>;
}
