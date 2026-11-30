# FYERS stop outage check

This check is for a broker-approved test environment and the separate live app only. Do not stop the shared Cloudways server or the paper host. The local fixture test does not prove broker behavior.

1. In the test environment, record the broker position and the broker's order ID for its accepted stop. Read the order back independently in FYERS Web or via the read-only order book. Check the contract, opposite side, product, protected quantity, trigger, limit (if applicable), and validity. Pending is not the same as filled, and in-transit is not confirmation.
2. Stop only the isolated test process. While it is offline, use the independent FYERS session to look up the same order ID. Record the timestamp, status, and remaining quantity. If the stop triggered, check the broker's trade book and net position; a triggered stop-limit can remain unfilled.
3. Restart the test process. Read and reconcile broker orders and positions before allowing new entries. The check fails if the broker record cannot be confirmed, the quantities differ, or restart produces a duplicate order. Don't carry a pending DAY stop forward as next-session protection.

Do not log FYERS credentials or full API responses; order-book responses can contain personal information. Elapsed time beyond expiry, market closure, and an outage without a trigger are not proof of execution.
