"use client";

import { useEffect, useState } from "react";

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
  const status = loading ? null : result?.status;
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

  return <section className="algo-os-card paper-workspace" role="tabpanel" aria-label="RSI kernal">
    <div className="algo-card-head">
      <div><h3>RSI kernal</h3><p>NIFTY · 1 minute · Paper only</p></div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="algo-action secondary" disabled={loading} onClick={() => setRequest(i => i + 1)}>Refresh</button>
        {status?.controlsReady && <button type="button" className="algo-action primary" disabled={saving || (!status.entriesEnabled && (!status.entriesReady || pending === true))} onClick={() => void changeEntries(!status.entriesEnabled)}>{status.entriesEnabled ? "Pause RSI entries" : "Enable RSI paper entries"}</button>}
        {status?.controlsReady && pending === true && !status.entriesEnabled && <button type="button" className="algo-action secondary" disabled={saving} onClick={() => void changeEntries(false)}>Cancel enable request</button>}
      </div>
    </div>
    <div role="status" className="algo-alert-box"><b>{loading ? "Checking worker" : !status ? "Worker status unavailable" :
      status.reviewRequired ? "Position review required" : !status.running ? "Worker stopped" :
      status.fresh ? "Worker online · fresh quotes" : "Worker online · waiting for quotes"}</b></div>
    <dl className="paper-operations">
      <div><dt>Starting capital</dt><dd>₹10,00,000</dd></div>
      <div><dt>Entries</dt><dd>{status ? status.entriesEnabled ? "Armed" : "Off" : "—"}</dd></div>
      <div><dt>Position</dt><dd>{status ? status.positionOpen ? "Open" : "None" : "—"}</dd></div>
      <div><dt>Last quote · IST</dt><dd>{status?.lastQuoteAt ? new Date(status.lastQuoteAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—"}</dd></div>
    </dl>
    {controlError && <p className="text-sm text-red-600" role="alert">{controlError}</p>}
    {status && pending !== undefined && status.entriesEnabled !== pending && <p className="text-sm" role="status">{pending ? "Enable" : "Pause"} requested. Worker confirmation pending.</p>}
    {status?.controlsReady && !status.entriesEnabled && !status.entriesReady && status.readinessReason && <p className="text-sm" role="status">{status.readinessReason}</p>}
  </section>;
}
