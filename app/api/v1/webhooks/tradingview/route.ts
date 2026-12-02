import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { evaluateAlgoSignal, recordAlgoEvent, type AlgoAutomationPayload, type AlgoDecision } from "../../../../lib/algo/automation";
import { persistAlgoSignalEvent } from "../../../../lib/algo/signalStore";
import { hashWebhookSecret } from "../../../../lib/algo/signalStore";
import { niftySignalCandle } from "../../../../lib/algo/niftySignal";
import { waitUntil } from "@vercel/functions";
import { syncWebhookSheet } from "../../../../lib/algo/googleSheets";
import { isolateTrackingSignal } from "../../../../lib/algo/trackingSignals";
import { isolateHamsSignal } from "../../../../lib/algo/hamsSignal";
import { isolateRibbonSignal } from "../../../../lib/algo/ribbonSignal";
import { RSI_KERNAL_STRATEGY_ID, rsiKernalCandle } from "../../../../lib/algo/rsiKernalSignal";
import { captureDeliveryTiming } from "../../../../lib/algo/signalTiming";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type TradingViewAction = "BUY" | "SELL" | "EXIT" | "CLOSE_LONG" | "CLOSE_SHORT";

type TradingViewWebhookPayload = {
  secret?: string;
  strategyId?: string;
  strategyVersionId?: string;
  signalId?: string;
  symbol?: string;
  timeframe?: string;
  action?: TradingViewAction;
  timestamp?: string;
  alertFiredAt?: string;
  price?: number | string;
  quantity?: number | string;
  strike?: number;
  optionType?: "CE" | "PE";
  expiry?: string;
  underlying?: string;
  stopLoss?: number;
  target?: number;
  confidence?: number;
  indicatorValue?: number;
  alertName?: string;
  automation?: AlgoAutomationPayload;
  metadata?: Record<string, unknown>;
};

type NormalizedSignal = {
  id: string;
  strategyId: string;
  strategyVersionId?: string;
  source: "TRADINGVIEW";
  symbol: string;
  action: TradingViewAction;
  timestamp: string;
  price?: number;
  timeframe?: string;
  quantity?: number;
  metadata: Record<string, unknown>;
  status: "RECEIVED" | "VALIDATED" | "REJECTED" | "EXECUTED" | "IGNORED";
  createdAt: string;
};

const seenSignals = new Map<string, number>();
const MAX_SIGNAL_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 5000;
const VALID_ACTIONS = new Set(["BUY", "SELL", "EXIT", "CLOSE_LONG", "CLOSE_SHORT"]);

function jsonError(message: string, status = 400, details?: unknown) {
  return NextResponse.json({ error: message, details }, { status });
}

function cleanupSeenSignals(now: number) {
  for (const [key, createdAt] of seenSignals.entries()) {
    if (now - createdAt > MAX_SIGNAL_AGE_MS) seenSignals.delete(key);
  }
  if (seenSignals.size <= MAX_CACHE_SIZE) return;
  const overflow = seenSignals.size - MAX_CACHE_SIZE;
  let removed = 0;
  for (const key of seenSignals.keys()) {
    seenSignals.delete(key);
    removed += 1;
    if (removed >= overflow) break;
  }
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function verifySignature(request: Request, rawBody: string) {
  const hmacSecret = process.env.TRADINGVIEW_WEBHOOK_HMAC_SECRET;
  if (!hmacSecret) return { ok: true };

  const signature =
    request.headers.get("x-tradingos-signature") ??
    request.headers.get("x-tradingview-signature") ??
    "";

  if (!signature) {
    return { ok: false, error: "Missing webhook signature." };
  }

  const expected = createHmac("sha256", hmacSecret).update(rawBody).digest("hex");
  const normalized = signature.replace(/^sha256=/i, "");
  if (!safeEqual(normalized, expected)) {
    return { ok: false, error: "Invalid webhook signature." };
  }

  return { ok: true };
}

function validatePayload(payload: TradingViewWebhookPayload) {
  const errors: string[] = [];
  if (!payload.strategyId?.trim()) errors.push("strategyId is required");
  if (!payload.signalId?.trim()) errors.push("signalId is required");
  if (!payload.symbol?.trim()) errors.push("symbol is required");
  if (!payload.action || !VALID_ACTIONS.has(payload.action)) {
    errors.push("action must be BUY, SELL, EXIT, CLOSE_LONG or CLOSE_SHORT");
  }
  if (!payload.timestamp) errors.push("timestamp is required");

  const timestampMs = payload.timestamp ? Date.parse(payload.timestamp) : Number.NaN;
  if (payload.timestamp && !Number.isFinite(timestampMs)) {
    errors.push("timestamp must be an ISO date string");
  }

  const price = typeof payload.price === "string" ? Number(payload.price) : payload.price;
  const quantity = typeof payload.quantity === "string" ? Number(payload.quantity) : payload.quantity;
  if (typeof payload.price !== "undefined" && (!Number.isFinite(price) || Number(price) <= 0)) {
    errors.push("price must be a positive number");
  }
  if (typeof payload.quantity !== "undefined" && (!Number.isFinite(quantity) || Number(quantity) <= 0)) {
    errors.push("quantity must be a positive number");
  }

  return { errors, timestampMs };
}

function normalizeSignal(payload: TradingViewWebhookPayload): NormalizedSignal {
  return {
    id: payload.signalId ?? "",
    strategyId: payload.strategyId ?? "",
    strategyVersionId: payload.strategyVersionId,
    source: "TRADINGVIEW",
    symbol: payload.symbol ?? "",
    action: payload.action as TradingViewAction,
    timestamp: new Date(payload.timestamp ?? Date.now()).toISOString(),
    price: typeof payload.price === "string" ? Number(payload.price) : payload.price,
    timeframe: payload.timeframe,
    quantity: typeof payload.quantity === "string" ? Number(payload.quantity) : payload.quantity,
    metadata: {
      ...(payload.metadata ?? {}),
      ...(payload.metadata?.niftyPaper ? { niftyPaper: niftySignalCandle(payload.metadata.niftyPaper, payload.timeframe) } : {}),
      ...(payload.metadata?.btcPaper ? { btcPaper: niftySignalCandle(payload.metadata.btcPaper, payload.timeframe) } : {}),
      strike: payload.strike,
      optionType: payload.optionType,
      expiry: payload.expiry,
      underlying: payload.underlying,
      stopLoss: payload.stopLoss,
      target: payload.target,
      confidence: payload.confidence,
      indicatorValue: payload.indicatorValue,
      alertName: payload.alertName
    },
    status: "VALIDATED",
    createdAt: new Date().toISOString()
  };
}

export async function POST(request: Request) {
  const receivedAt = Date.now();
  let rawBody = "";
  let step = "webhook_validation";
  let signalRef: { signalId: string; strategyId: string } | undefined;
  function report(outcome: "failed" | "slow", cause: string, upstreamStatus?: number, durationMs = Date.now() - receivedAt) {
    console.warn(JSON.stringify({
      event: "tradingview_webhook_diagnostic", at: new Date().toISOString(),
      step, outcome, cause, durationMs, upstreamStatus, ...signalRef
    }));
  }

  try {
    rawBody = await request.text();
    const signature = await verifySignature(request, rawBody);
    if (!signature.ok) {
      report("failed", "signature_rejected");
      return jsonError(signature.error ?? "Invalid signature.", 401);
    }

    let payload: TradingViewWebhookPayload;
    try {
      payload = isolateRibbonSignal(isolateHamsSignal(isolateTrackingSignal(JSON.parse(rawBody) as TradingViewWebhookPayload)));
    } catch {
      report("failed", "invalid_json");
      return jsonError("Invalid JSON payload.");
    }

    const configuredSecret = process.env.TRADINGVIEW_WEBHOOK_SECRET;
    if (configuredSecret && !safeEqual(String(payload.secret ?? ""), configuredSecret)) {
      report("failed", "secret_rejected");
      return jsonError("Invalid webhook secret.", 401);
    }
    if (!configuredSecret && !payload.secret) {
      return jsonError("Webhook secret is required. Configure TRADINGVIEW_WEBHOOK_SECRET for production.", 401);
    }

    const isRsi = payload.strategyId === RSI_KERNAL_STRATEGY_ID;
    const rsiCandle = isRsi ? rsiKernalCandle(payload) : null;
    if ((isRsi && !rsiCandle) || (!isRsi && payload.metadata?.rsiKernalPaper !== undefined))
      return jsonError("Invalid RSI kernal paper signal.", 422);
    if (rsiCandle) {
      if (payload.signalId === payload.timestamp || payload.signalId === (payload.metadata?.rsiKernalPaper as { barOpen?: string }).barOpen)
        payload.signalId = `rsi-${rsiCandle.closedAt}-${payload.action}`;
      payload.metadata = { rsiKernalPaper: rsiCandle };
    }
    const { errors, timestampMs } = validatePayload(payload);
    if (errors.length) return jsonError("Webhook validation failed.", 422, errors);
    if (/GOLD|XAU/i.test(payload.symbol ?? "") || payload.strategyId === "gold_vantage_tracking_v1" || payload.automation?.underlying === "GOLD") return jsonError("Gold module has been removed.", 410);
    if (payload.strategyId?.startsWith("__")) return jsonError("Reserved strategy ID.", 422);
    if (payload.strategyId === "nifty_ribbon_test_3m_v1") return jsonError("Ribbon paper strategy has been retired.", 410);
    if (payload.metadata?.niftyPaper && !niftySignalCandle(payload.metadata.niftyPaper, payload.timeframe)) return jsonError("Invalid NIFTY signal candle. Market ticks cannot be submitted by webhook.", 422);
    if (payload.metadata?.btcPaper && (!niftySignalCandle(payload.metadata.btcPaper, payload.timeframe) || payload.timeframe !== "1")) return jsonError("Invalid BTC candle; confirmed 1-minute signal candles only.", 422);

    const skewMs = Math.abs(receivedAt - timestampMs);
    if (skewMs > MAX_SIGNAL_AGE_MS) {
      return jsonError("Webhook timestamp is outside the allowed replay window.", 422);
    }

    cleanupSeenSignals(receivedAt);
    const dedupeKey = `${hashWebhookSecret(String(payload.secret))}:${payload.strategyId}:${payload.signalId}`;
    if (seenSignals.has(dedupeKey)) {
      return NextResponse.json(
        {
          status: "IGNORED",
          reason: "Duplicate signal.",
          signalId: payload.signalId
        },
        { status: 202 }
      );
    }

    const signal = normalizeSignal(payload);
    signalRef = { signalId: signal.id.slice(0, 160), strategyId: signal.strategyId.slice(0, 80) };
    const decision: AlgoDecision = isRsi
      ? { accepted: true, executionMode: "PAPER", stage: "READY_FOR_PAPER", reasons: ["RSI kernal signal received; receipt is not a fill."], checks: [{ label: "Paper strategy", ok: true, message: "RSI kernal only; live orders disabled." }] }
      : signal.strategyId === "nifty_ribbon_test_3m_v1"
      ? { accepted: true, executionMode: "PAPER", stage: "READY_FOR_PAPER", reasons: ["Saved for the isolated NIFTY Ribbon Test worker; receipt is not an entry fill."], checks: [{ label: "Dedicated paper route", ok: true, message: "Ribbon Test only; live execution disabled." }] }
      : signal.strategyId === "nifty_hams_final_3m_v1"
      ? { accepted: true, executionMode: "PAPER", stage: "READY_FOR_PAPER", reasons: ["Saved for the isolated HAMS Final paper worker; receipt is not an entry fill."], checks: [{ label: "Dedicated paper route", ok: true, message: "HAMS Final only; live execution disabled." }] }
      : evaluateAlgoSignal(signal, payload.automation ?? {});
    signal.metadata.deliveryTiming=captureDeliveryTiming(payload.alertFiredAt,new Date(receivedAt).toISOString(),new Date().toISOString());
    const event = { receivedAt: new Date(receivedAt).toISOString(), signal, decision };
    recordAlgoEvent(event);
    step = "supabase_signal_write";
    const writeStartedAt = Date.now();
    const persistence = await persistAlgoSignalEvent({
      event,
      secret: String(payload.secret ?? ""),
      rawPayload: payload as Record<string, unknown>
    });
    const writeMs = Date.now() - writeStartedAt;
    if (!persistence.ok) {
      const status = persistence.upstreamStatus;
      report("failed", persistence.skipped ? "app_configuration_missing" : status === 429 ? "supabase_rate_limit" : status ? "supabase_error_response" : "cause_unconfirmed", status, writeMs);
      return jsonError("Signal was not durably saved. Retry delivery.", 503);
    }
    if (writeMs >= 1000) report("slow", "cause_unconfirmed", undefined, writeMs);
    step = "webhook_response";
    seenSignals.set(dedupeKey, receivedAt);
    try { if (process.env.SHEETS_DAILY_SYNC_ENABLED !== "true") waitUntil(syncWebhookSheet(String(payload.secret ?? ""))); }
    catch { /* An unavailable reporting scheduler must not reject a saved signal. */ }

    return NextResponse.json(
      {
        status: decision.accepted ? "ACCEPTED" : "REJECTED",
        signal,
        decision,
        queued: decision.accepted,
        persistence,
        nextStep: isRsi ? "Await the RSI kernal paper worker. No real order is sent."
          : decision.accepted
          ? "Resolve option chain contract -> run broker dry-run -> execute PAPER/LIVE according to strategy mode."
          : "Signal rejected by automation checks."
      },
      // A trading-rule rejection is still a successfully received webhook.
      { status: 202 }
    );
  } catch (error) {
    report("failed", step === "supabase_signal_write" ? "cause_unconfirmed" : "webhook_handler_error");
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "TradingView webhook failed." },
      { status: 500 }
    );
  }
}
