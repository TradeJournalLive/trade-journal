export const signalGroups = [["NIFTY_HAMS", "NIFTY HAMS Final"], ["RSI_KERNAL", "RSI kernal"]] as const;
export function signalGroup(signal: { symbol?: string; strategyId?: string }) {
  if (signal.symbol !== "NSE:NIFTY") return null;
  if (signal.strategyId === "nifty_hams_final_3m_v1") return "NIFTY_HAMS";
  if (signal.strategyId === "nifty_rsi_kernal_1m_v1") return "RSI_KERNAL";
  return null;
}
