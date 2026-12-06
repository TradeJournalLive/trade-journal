export type IndiaVixObservation = { value: number; at: string };

const missingVixTargetCap = 70;
const bandCaps = [30, 40, 50, 60, 70, 80, 90] as const;

export function indiaVixTarget(entryAt: string, quote?: IndiaVixObservation) {
  const age = quote ? Date.parse(entryAt) - Date.parse(quote.at) : NaN;
  if (!quote || !Number.isFinite(quote.value) || quote.value <= 0 || !(age >= 0 && age <= 60000)) {
    return { capPoints: missingVixTargetCap, observation: undefined };
  }
  const index = Math.max(11, Math.min(Math.floor(quote.value), 17)) - 11;
  const capPoints = bandCaps[index] ?? missingVixTargetCap;
  return { capPoints, observation: { ...quote } };
}
