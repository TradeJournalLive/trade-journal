"use client";

import { useEffect, useState } from "react";

type Status = {
  running: boolean;
  entriesEnabled: boolean;
  positionOpen: boolean;
  reviewRequired: boolean;
  lastQuoteAt: string | null;
  fresh: boolean;
};

export default function RsiKernalPaper() {
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<{ request: number; status: Status | null }>();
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

  return <section className="algo-os-card paper-workspace" role="tabpanel" aria-label="RSI kernal">
    <div className="algo-card-head">
      <div><h3>RSI kernal</h3><p>NIFTY · 1 minute · Paper only</p></div>
      <button type="button" className="algo-action secondary" disabled={loading} onClick={() => setRequest(i => i + 1)}>Refresh</button>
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
  </section>;
}
