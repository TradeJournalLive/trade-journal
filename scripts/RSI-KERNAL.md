# RSI kernal

Deploy as a separate Node 24 app with entry file `scripts/independent-paper-runner.cjs`. Do not switch a production or rehearsal app to this profile.

- Set `INDEPENDENT_PAPER_MODE=SHADOW` and `INDEPENDENT_PAPER_PROFILE=RSI_KERNAL`.
- Set `INDEPENDENT_PAPER_DB` to an absolute persistent private path ending in `rsi-kernal.sqlite`. Do not reuse another app's storage.
- Configure a dedicated `INDEPENDENT_PAPER_WEBHOOK_SECRET` (32+ random characters) and separate `INDEPENDENT_PAPER_ADMIN_TOKEN` (32+ random characters). The current store identity is bound to the webhook secret; plan a storage identity migration before rotating it.
- Set `INDEPENDENT_SYNTHETIC_INPUT=0`. Configure an approved read-only feed via `INDEPENDENT_FYERS_APP_ID` and `INDEPENDENT_FYERS_TOKEN`. Do not copy paper/live credentials into this app without approval.
- Check `/health` for RSI kernal, advancing fresh feed timestamps, and disabled real orders. Fresh ledgers start with INR 1,000,000 and entries off. Check the protected `GET /state/rsi-kernal` with the admin bearer token. After validating the feed, use protected `POST /control` with `{"strategy":"rsi-kernal","enabled":true,"id":"rsi-arm-unique-id"}`.

Use only the dedicated app's HTTPS `/api/v1/webhooks/tradingview` endpoint for the two existing **RSI kernal** alerts. Both are NSE:NIFTY, 1 minute, once per bar close. Payload for Possible Bullish Pivot (use SELL for Possible Bearish Pivot):

```json
{
  "secret": "ENTER_DEDICATED_WEBHOOK_SECRET_PRIVATELY",
  "strategyId": "nifty_rsi_kernal_1m_v1",
  "signalId": "{{time}}",
  "symbol": "NSE:NIFTY",
  "action": "BUY",
  "timeframe": "1",
  "automation": {"mode": "PAPER", "enabled": false},
  "metadata": {"niftyPaper": {"kind": "SIGNAL", "barOpen": "{{time}}", "high": "{{high}}", "low": "{{low}}"}}
}
```

TradingView can reject a standalone placeholder embedded within another string. The RSI worker adds the action internally when constructing the durable signal key.

Run `node scripts/rsi-kernal-selftest.cjs` before deploying.
