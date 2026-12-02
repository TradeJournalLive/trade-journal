import { niftySignalCandle } from "./niftySignal";

export const RSI_KERNAL_STRATEGY_ID = "nifty_rsi_kernal_1m_v1";

export function rsiKernalCandle(payload: {
  symbol?: string; action?: string; timeframe?: string;
  automation?: { mode?: string; enabled?: boolean };
  metadata?: Record<string, unknown>;
}) {
  const meta = payload.metadata;
  if (payload.symbol !== "NSE:NIFTY" || payload.timeframe !== "1" ||
      (payload.action !== "BUY" && payload.action !== "SELL") ||
      payload.automation?.mode !== "PAPER" || payload.automation.enabled !== false ||
      !meta || ["niftyPaper", "hamsFinalPaper", "ribbonPaper", "btcPaper", "diagnostic", "trackingOnly"].some(key => key in meta)) return null;
  return niftySignalCandle(meta.rsiKernalPaper, "1");
}
