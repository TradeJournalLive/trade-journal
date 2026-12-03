import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const res = await fetch("https://nodejs-1686001-6816137.cloudwaysnodeapps.com/health", {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw Error();
    const health = await res.json();
    const strategy = health?.strategies?.["RSI kernal"];
    if (health?.mode !== "SHADOW" || health.realOrdersEnabled !== false ||
        typeof strategy?.enabled !== "boolean" || typeof strategy.positionOpen !== "boolean") throw Error();
    const tick = health.feed?.lastTickAt;
    const timestamp = typeof tick === "string" ? Date.parse(tick) : NaN;
    const age = Date.now() - timestamp;
    return NextResponse.json({
      running: health.runnerStatus === "RUNNING",
      entriesEnabled: strategy.enabled,
      positionOpen: strategy.positionOpen,
      reviewRequired: strategy.reviewRequired === true,
      controlsReady: health.paperControl?.available === true,
      entriesReady: health.paperControl?.canEnable === true,
      readinessReason: typeof health.paperControl?.reason === "string" ? health.paperControl.reason : null,
      lastQuoteAt: Number.isFinite(timestamp) && age >= 0 ? new Date(timestamp).toISOString() : null,
      fresh: age >= 0 && age <= 5000,
    }, { headers });
  } catch {
    return NextResponse.json({ error: "RSI kernal status unavailable." }, { status: 503, headers });
  }
}
