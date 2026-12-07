# RSI paper position recovery

This is a private operator control for the dedicated RSI `SHADOW` worker. It cannot place broker orders and is not available on the shared worker or the TradingView webhook. It does not make a partial price history complete.

1. Read `GET /state/rsi-kernal` and `GET /incidents` using the existing worker admin authorization. Identify the exact `review.id`, `rules.position.contract.id`, and `rules.position.openedAt`. Use those as `incidentId`, `contract`, and `openedAt` in the request. Do not disclose bearer credentials or record them in shell history.
2. Review the relevant TradingView alerts and retain the original market-data export privately. Do not use manufactured quotes, use LTP in place of bid history, or assume a missed exit did not happen. The operator, not the endpoint, verifies where the supplied market data came from.
3. Send `POST /recovery/rsi-kernal` with `Authorization: Bearer <RSI worker admin token>` and JSON. Do not use a webhook or FYERS credential for authorization.

For `action: "RESUME"`, use `source: "FYERS_BID_HISTORY"` and `windows: [[fromMs, toMs, lowBid, highBid], ...]`. These are contiguous best-bid ranges from an independently retained feed, no more than five seconds each. Begin at or before the earlier missing observation (no earlier than entry); end within five seconds of the worker's fresh internal quote for the same contract. Bid ranges and the current bid must be strictly between the saved stop and target. Traded-price candles alone cannot resume monitoring.

For `action: "TIME_EXIT_ESTIMATE"`, use `source: "FYERS_1M_OHLC"` and `bars: [[openTimeMs, open, high, low, close], ...]`. Supply each complete one-minute candle from the entry minute through the same-day 14:50 IST candle, inclusive. The endpoint rejects any earlier candle that touches the stop or target. It uses the 14:50 candle open as the exit estimate, calculates paper charges and net P&L, leaves entries switched off, and marks the fill unverified. It does not decide which level came first or infer an opposite breakout from option candles.

Both actions fail without changing the ledger if a setup or exit was already pending, the reviewed position does not match, or the evidence is incomplete. For a time-exit estimate only, queued alerts that closed at or after the same session's cutoff cannot change the outcome. These are retained and marked `SETUP_EXPIRED` atomically with the exit. A queued alert from before the cutoff or another session blocks the estimate. Review queue times privately with `GET /recovery/rsi-kernal`.

A successful command records its evidence hash and the original incident ID; repeating the identical command does not apply it twice. Check `GET /state/rsi-kernal` and `GET /incidents` for the result. Keep the original evidence alongside the operator record because the worker stores the hash and summary, not the raw history.
