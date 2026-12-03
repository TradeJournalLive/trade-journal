# HAMS automation replay

Run this from a repository checkout with the existing dependencies installed:

```sh
node scripts/hams-automation-replay.cjs tests/fixtures/hams-automation-replay.json
node --test tests/hams-automation-replay.test.cjs tests/nifty-limit-v2.test.cjs
```

The JSON input has `startedAt` and an ordered `events` array. Each event is a HAMS 3-minute TradingView payload (`kind: signal`, `at`, optional `receivedAt`, `payload`) or an observed index and option snapshot (`kind: tick`, `at`, `spot`, `chain`). Use UTC timestamps and remove credentials before storing market fixtures. Tick quotes carry the same contract, timestamp, lot and depth fields as the paper rules. The included prices and contract are synthetic.

The replay loads the same HAMS adapter and rules as its source branch. It records the strategy's order proposals before the paper fill model runs, so thin depth may produce a proposal without a simulated fill. The output keeps proposals, rule decisions and simulated fills separate. It deduplicates two alert IDs for the same candle and side, and stops a replay at a feed gap during a pending setup or open shadow position.

There is no network client, account token, production database, broker order transport, or HTTP endpoint in this command. The replay starts a fresh simulated ledger; it does not import production P&L or change HAMS settings. Orders in the report are not broker orders. Before integrating this trace with a live worker, match the HAMS rules revision to the running paper worker and compare both outputs on the same ordered market observations. Real orders still need broker reconciliation and position protection; simulated fills cannot satisfy either requirement.
