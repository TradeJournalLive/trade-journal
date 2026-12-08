import { istSession, type LimitEntryPolicy } from "./niftyLimitPaper";

const windows = [[555, 600], [661, 690], [720, 750], [840, 886]] as const;

function sessionAt(at: string) {
  if (!Number.isFinite(Date.parse(at))) return null;
  const { day, minute } = istSession(at);
  const window = windows.find(([from, until]) => minute >= from && minute < until);
  return { friday: new Date(`${day}T00:00:00Z`).getUTCDay() === 5, key: window ? `${day}:${window[0]}` : null };
}

export const hamsEntrySchedule: LimitEntryPolicy = {
  firstMinute: windows[0][0],
  block(receivedAt, at) {
    const received = sessionAt(receivedAt), current = sessionAt(at);
    if (received?.friday || current?.friday) return { status: "FRIDAY_NO_ENTRY", reason: "HAMS does not open new paper positions on Fridays." };
    if (!received?.key) return { status: "OUTSIDE_ENTRY_WINDOW", reason: "The HAMS signal was received outside an entry window; no new position is allowed." };
    if (received.key !== current?.key) return { status: "ENTRY_WINDOW_EXPIRED", reason: "The original HAMS entry window ended; this setup cannot open a position in a later window." };
    return null;
  },
};
