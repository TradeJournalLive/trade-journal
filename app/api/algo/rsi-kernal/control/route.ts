import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { accountId } from "../../../../lib/algo/accountConnections";
import { sameOrigin } from "../../../../lib/algo/connection";
import { getServerSupabase } from "../../../../lib/algo/signalStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const strategy = "__rsi_kernal_control__";
const signalId = "entry-control";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

function scope() {
  const value = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

export async function GET(request: Request) {
  const expected = scope();
  const credential = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!expected || !credential || !timingSafeEqual(createHash("sha256").update(credential).digest(), Buffer.from(expected, "hex"))) return reply({ error: "Unauthorized" }, 401);
  const db = getServerSupabase();
  if (!db) return reply({ error: "RSI controls are unavailable" }, 503);
  const { data, error } = await db.from("tradingview_signal_events").select("raw_payload").eq("secret_hash", expected).eq("strategy_id", strategy).eq("signal_id", signalId).maybeSingle();
  return error ? reply({ error: "RSI controls are unavailable" }, 503) : reply({ command: data?.raw_payload ?? null });
}

export async function POST(request: Request) {
  const owner = process.env.RSI_FYERS_ACCOUNT_ID;
  const expected = scope();
  if (!owner || !expected || !sameOrigin(request) || await accountId() !== owner) return reply({ error: "Unauthorized" }, 403);
  const db = getServerSupabase();
  if (!db) return reply({ error: "RSI controls are unavailable" }, 503);
  let enabled: unknown;
  try { enabled = (await request.json())?.enabled; } catch { return reply({ error: "Invalid control request" }, 400); }
  if (typeof enabled !== "boolean") return reply({ error: "Invalid control request" }, 400);
  const requestedAt = new Date().toISOString();
  const command = { id: randomUUID(), enabled, requestedAt };
  const { error } = await db.from("tradingview_signal_events").upsert({
    secret_hash: expected, strategy_id: strategy, signal_id: signalId, source: "TRADINGVIEW", symbol: "NSE:NIFTY",
    action: "EXIT", received_at: requestedAt, signal_timestamp: requestedAt, status: "VALIDATED", accepted: false,
    execution_mode: "PAPER", stage: "SIGNAL_RECEIVED", signal: {}, decision: {}, raw_payload: command
  }, { onConflict: "secret_hash,strategy_id,signal_id" });
  return error ? reply({ error: "Could not queue the RSI control" }, 503) : reply({ command }, 202);
}
