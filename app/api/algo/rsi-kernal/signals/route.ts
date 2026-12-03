import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { accountId } from "../../../../lib/algo/accountConnections";
import { getServerSupabase } from "../../../../lib/algo/signalStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const strategy = "nifty_rsi_kernal_1m_v1";
const reply = (data: object, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 30 && Number.isFinite(Date.parse(value));
type Receipt = { id: string; action: "BUY" | "SELL"; closedAt: string; receivedAt: string; status: string };

function isReceipt(value: unknown): value is Receipt {
  const row = value as Partial<Receipt> | null;
  return !!row && typeof row === "object" && typeof row.id === "string" && /^rsi-kernal-[\dTZ:.-]+-NIFTY-(BUY|SELL)$/.test(row.id) && row.id.length <= 100 &&
    (row.action === "BUY" || row.action === "SELL") && row.id.endsWith(`-${row.action}`) && timestamp(row.closedAt) && timestamp(row.receivedAt) &&
    typeof row.status === "string" && /^[A-Z_]{1,64}$/.test(row.status);
}

export async function POST(request: Request) {
  const expected = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  const key = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) || !key ||
      !timingSafeEqual(createHash("sha256").update(key).digest(), Buffer.from(expected, "hex"))) return reply({ error: "Unauthorized" }, 401);
  const db = getServerSupabase();
  if (!db) return reply({ error: "Signal storage unavailable" }, 503);
  try {
    const body = await request.text();
    if (body.length > 24000) return reply({ error: "Batch too large" }, 413);
    const records: unknown = JSON.parse(body);
    if (!Array.isArray(records) || !records.length || records.length > 50 || !records.every(isReceipt) ||
        new Set(records.map(row => row.id)).size !== records.length) return reply({ error: "Invalid RSI receipts" }, 422);
    const rows = records.map(row => ({
      secret_hash: expected, strategy_id: strategy, signal_id: row.id, source: "TRADINGVIEW",
      symbol: "NSE:NIFTY", action: row.action, received_at: row.receivedAt, signal_timestamp: row.closedAt,
      status: "VALIDATED", accepted: false, execution_mode: "PAPER", stage: "SIGNAL_RECEIVED",
      signal: { id: row.id, strategyId: strategy, symbol: "NSE:NIFTY", action: row.action, timestamp: row.closedAt },
      decision: { status: row.status }, raw_payload: {}
    }));
    const { error } = await db.from("tradingview_signal_events").upsert(rows, { onConflict: "secret_hash,strategy_id,signal_id" });
    return error ? reply({ error: "Unable to store RSI receipts" }, 503) : reply({ stored: rows.length });
  } catch { return reply({ error: "Invalid RSI receipt request" }, 400); }
}

export async function GET(request: Request) {
  const owner = process.env.RSI_FYERS_ACCOUNT_ID;
  const scope = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  if (!owner || !scope || await accountId() !== owner) return reply({ error: "RSI signal log is not available for this account" }, 403);
  const db = getServerSupabase();
  if (!db) return reply({ error: "Signal storage unavailable" }, 503);
  const day = new URL(request.url).searchParams.get("date");
  const start = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00+05:30`) : NaN;
  if (!Number.isFinite(start)) return reply({ error: "Invalid date" }, 400);
  const { data, error } = await db.from("tradingview_signal_events").select("signal_id,action,received_at,signal_timestamp,decision")
    .eq("secret_hash", scope).eq("strategy_id", strategy).gte("received_at", new Date(start).toISOString())
    .lt("received_at", new Date(start + 86400000).toISOString()).order("received_at", { ascending: false }).limit(250);
  if (error) return reply({ error: "Unable to load RSI receipts" }, 503);
  return reply({ receipts: (data || []).map(row => ({ id: row.signal_id, action: row.action, receivedAt: row.received_at, closedAt: row.signal_timestamp, status: row.decision?.status || "RECEIVED" })) });
}
