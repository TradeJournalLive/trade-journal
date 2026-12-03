import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { accountId } from "../../../../lib/algo/accountConnections";
import { getServerSupabase } from "../../../../lib/algo/signalStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const strategy = "__rsi_kernal_portfolio__";
const id = "paper-portfolio";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

export async function POST(request: Request) {
  const scope = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  const key = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!scope || !/^[a-f0-9]{64}$/.test(scope) || !key || !timingSafeEqual(createHash("sha256").update(key).digest(), Buffer.from(scope, "hex"))) return reply({ error: "Unauthorized" }, 401);
  const db = getServerSupabase();
  if (!db) return reply({ error: "Portfolio storage unavailable" }, 503);
  try {
    const body = await request.text();
    if (body.length > 32000) return reply({ error: "Snapshot too large" }, 413);
    const { publishedAt, dashboard, trades } = JSON.parse(body);
    const age = Date.now() - Date.parse(publishedAt);
    if (!Number.isFinite(age) || age < -5000 || age > 60000 || !dashboard || typeof dashboard.enabled !== "boolean" ||
        (dashboard.position !== null && typeof dashboard.position?.contract !== "string") || !Array.isArray(trades) || trades.length > 50) return reply({ error: "Invalid RSI portfolio snapshot" }, 422);
    const { error } = await db.from("tradingview_signal_events").upsert({
      secret_hash: scope, strategy_id: strategy, signal_id: id, source: "TRADINGVIEW", symbol: "NSE:NIFTY",
      action: "EXIT", received_at: publishedAt, signal_timestamp: publishedAt, status: "VALIDATED", accepted: false,
      execution_mode: "PAPER", stage: "SIGNAL_RECEIVED", signal: {}, decision: {}, raw_payload: { publishedAt, dashboard, trades }
    }, { onConflict: "secret_hash,strategy_id,signal_id" });
    return error ? reply({ error: "Portfolio storage unavailable" }, 503) : reply({ stored: true });
  } catch { return reply({ error: "Invalid portfolio request" }, 400); }
}

export async function GET() {
  const owner = process.env.RSI_FYERS_ACCOUNT_ID;
  const scope = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  if (!owner || !scope || await accountId() !== owner) return reply({ error: "RSI portfolio not available for this account" }, 403);
  const db = getServerSupabase();
  if (!db) return reply({ error: "Portfolio storage unavailable" }, 503);
  const { data, error } = await db.from("tradingview_signal_events").select("raw_payload").eq("secret_hash", scope).eq("strategy_id", strategy).eq("signal_id", id).maybeSingle();
  return error ? reply({ error: "Unable to load RSI portfolio" }, 503) : reply({ portfolio: data?.raw_payload ?? null });
}
