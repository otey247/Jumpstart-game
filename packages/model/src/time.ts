// The model's clock. Hosted clients set it to server time (docs/architecture.md, "Time") so that every new
// timestamp and every timer agrees across devices; everything else uses Date.now.

type TimeSource = () => number;

const systemTime: TimeSource = () => Date.now();
let source: TimeSource = systemTime;

/** Use `fn` for every timestamp the model makes, or the system clock again with null. */
export function setTimeSource(fn: TimeSource | null): void {
  source = fn ?? systemTime;
}

/** Epoch milliseconds from the current time source. */
export function timeNow(): number {
  return source();
}

/** The fallback timestamp for a value read from a document that has none: reading must not depend on the reader's clock. */
export const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

export const nowIso = (now: number = timeNow()): string => new Date(now).toISOString();

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The local calendar date as YYYY-MM-DD, as the companion shows "today". */
export function todayIso(now: number = timeNow()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
