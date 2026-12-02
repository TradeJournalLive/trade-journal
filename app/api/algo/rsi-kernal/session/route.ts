import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { readAccountConnection } from "../../../../lib/algo/accountConnections";
import { readFyers } from "../../../../lib/algo/fyersConnection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (value: object, status: number) =>
  NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store" } });

export async function POST(request: Request) {
  const expected = process.env.RSI_FYERS_WORKER_KEY_SHA256;
  const userId = process.env.RSI_FYERS_ACCOUNT_ID;
  const marketDataAppId = process.env.RSI_FYERS_MARKET_DATA_APP_ID;
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) ||
      !userId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(userId) ||
      !marketDataAppId || !/^[A-Za-z0-9]{5,76}-100$/.test(marketDataAppId)) {
    return reply({ code: "RSI_SESSION_NOT_CONFIGURED" }, 404);
  }
  const key = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!key || !timingSafeEqual(createHash("sha256").update(key).digest(), Buffer.from(expected, "hex"))) {
    return reply({ code: "RSI_SESSION_ACCESS_DENIED" }, 401);
  }
  try {
    const device = await readAccountConnection(userId, "fyers");
    const session = device ? await readFyers(device) : null;
    if (session?.appId !== marketDataAppId || !session.accessToken) {
      return reply({ code: "RSI_MARKET_DATA_LOGIN_REQUIRED" }, 409);
    }
    return reply({ appId: session.appId, accessToken: session.accessToken }, 200);
  } catch {
    return reply({ code: "RSI_SESSION_UNAVAILABLE" }, 503);
  }
}
