"use client";

import { useEffect, useState } from "react";

type Receipt = { id: string; action: "BUY" | "SELL"; receivedAt: string; closedAt: string; status: string };
const time = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export default function RsiKernalSignals({ date }: { date: string }) {
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ date: string; rows: Receipt[]; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    void fetch(`/api/algo/rsi-kernal/signals?date=${encodeURIComponent(date)}`, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.receipts)) throw Error(body.error || "RSI signal log is unavailable.");
        if (!controller.signal.aborted) setResult({ date, rows: body.receipts });
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ date, rows: [], error: error.message });
      });
    return () => controller.abort();
  }, [date, refresh]);

  const loaded = result?.date === date ? result : undefined;
  return <section className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="font-semibold">RSI kernal signals</h3>
      <button type="button" className="algo-action secondary" disabled={!loaded} onClick={() => setRefresh(v => v + 1)}>Refresh</button>
    </div>
    {loaded?.error ? <p role="alert" className="text-sm text-red-600">{loaded.error}</p> :
      <div className="overflow-auto"><table className="algo-os-table"><thead><tr><th>Received · IST</th><th>Signal close · IST</th><th>Action</th><th>Instrument</th><th>Decision</th></tr></thead>
        <tbody>{loaded?.rows.length ? loaded.rows.map(row => <tr key={row.id}>
          <td>{time.format(new Date(row.receivedAt))}</td><td>{time.format(new Date(row.closedAt))}</td>
          <td>{row.action}</td><td>NSE:NIFTY</td><td>{row.status.replaceAll("_", " ")}</td>
        </tr>) : <tr><td colSpan={5}>{loaded ? "No RSI kernal signals received for this date." : "Loading RSI signals..."}</td></tr>}</tbody>
      </table></div>}
  </section>;
}
