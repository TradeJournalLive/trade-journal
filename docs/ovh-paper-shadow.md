# OVH paper-worker rehearsal

This is a parallel host test, not a production cutover. Cloudways remains the only production paper worker. Vercel, Supabase and all production TradingView alerts remain unchanged. Never copy production secrets, a FYERS access token, or a production checkpoint into the shadow service.

## Bring up the isolated host

1. Use a Linux VPS with systemd, Node 24 at /usr/bin/node, and Caddy. Give it a dedicated HTTPS hostname and point only that hostname at the VPS. Allow HTTP/HTTPS for Caddy; restrict SSH to authorized access. Do not expose port 3019.
2. Check out the verified rehearsal commit into /opt/trade-journal-shadow. Install with npm ci --include=dev (the worker runtime uses TypeScript) and run node --test tests/ovh-independent-stage.test.cjs tests/independent-paper-feed.test.cjs before installing the service.
3. Install deploy/ovh-shadow/trade-journal-shadow.service in /etc/systemd/system. Create /etc/trade-journal-shadow.env readable only by root (mode 0600) using shadow.env.example. Set the HTTPS origin, a **new** 64-character lowercase hex seed, and a unique admin password of at least 24 characters. Generate the seed on the VPS with openssl rand -hex 32 and save it privately; changing it later changes the database owner.
4. Install the Caddy site block after replacing shadow.example.com with the actual hostname. Run caddy validate on the merged Caddyfile before reloading. Use systemd-analyze verify on the unit, then reload systemd and start only trade-journal-shadow. Check curl --fail http://127.0.0.1:3019/health on the VPS: SHADOW, realOrdersEnabled false, selftest PASSED, and no armed strategies. Check that the public HTTPS /stage shows the sign-in form and public /health and /tick return 404.
5. Before adding a feed or creating alerts, run the offline check from the VPS. It rejects configured feeds, armed strategies, queued work, a production import, or a failed self-test. Restart the shadow unit once, wait for it to report healthy, then verify the same installation ID and exactly one additional boot:

   ```sh
   baseline=$(mktemp)
   node scripts/ovh-shadow-smoke.cjs > "$baseline"
   sudo systemctl restart trade-journal-shadow
   node scripts/ovh-shadow-smoke.cjs "$baseline"
   ```

   Continue only if both commands report `PASSED` (the first writes its report to the file). Make an encrypted off-host backup of the shadow state and verify restore to an isolated location. The restart check alone is not a backup verification.

## PostgreSQL rehearsal

Run `bash deploy/ovh-shadow/rehearse-postgres.sh` as an unprivileged user with the PostgreSQL server and client binaries on `PATH`. It starts a temporary cluster on a private Unix socket, creates and restores a synthetic dump, and verifies rows, exact net P&L, duplicate prevention, foreign keys, and identity sequence continuity. It accepts no URL or source database, does not start a machine-wide service, and cleans up the temporary cluster. On the VPS, run it before connecting any app to PostgreSQL. This tests the tools, not the real schema or the migration.

The shadow worker still uses its existing SQLite state for this phase. Before a production PostgreSQL cutover, inventory actual database tables and uses of Supabase Auth, the Data API, storage and functions. Rehearse importing an approved backup into a separate database, preserving user IDs, ownership boundaries, and encryption-key access. Compare row counts and financial totals by strategy; include worker-local checkpoints and pending queues in the cutover plan. Test the application with Supabase Data API access blocked and verify entry and exit processing still function. Do not downgrade Supabase or cancel Cloudways while they are still needed for production or rollback.

## Market and signal checks

- Leave the FYERS settings unset until the offline checks pass. Use a dedicated non-trading FYERS configuration with the OVH HTTPS /stage/fyers/callback URL. Confirm with FYERS that the extra session and subscriptions won't disturb the production feed; otherwise use recorded data for comparison and test the separate feed with production left untouched. Do not use the live-order API app.
- Use a separate rehearsal alert with the OVH webhook URL and private shadow webhook credential. First verify receipt with entries off. Once the feed is fresh and the signal schema is confirmed, explicitly arm only the intended shadow strategy.
- Compare by signal ID across several sessions: accepted/ignored reason, lot size, entry and exit decision, and any missed or duplicated signals. Reconcile results from identical recorded inputs for exact comparison. Live delivery timing can differ; log that separately. This branch uses the independent shadow runner, so a green host check alone does not establish parity with the production worker.

## Production decision

No production cutover is scripted here. Before scheduling one, inventory the actual Cloudways worker version, deployed environment, active strategies, private state size, and alert destinations. Agree on acceptable parity results and verify a consistent backup and restore of the production state. Cut over after hours only when positions and pending setup state have been verified. Stop Cloudways before OVH can take ownership or write to the shared Supabase project; keep Cloudways stopped but available for rollback. Any rollback must verify ownership and account for the newest state and processed signals on OVH.
