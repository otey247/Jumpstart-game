// Text and value coercion shared by every normalizer. The companion's helpers (str, num, isoDate, plural,
// shortText) with the same names, made strict enough for values any scribe can write into a document.

import { str } from "@gt/content";

export { str };
export { nowIso, todayIso } from "./time.ts";

/** Caps on free text, in characters (code points). Rendering still escapes everything. */
export const LIMITS = Object.freeze({
  /** Note text, Find out detail and results, and suggestions. */
  text: 4000,
  /** Client, table, player, and people names. */
  name: 120,
  /** Other one-line fields, such as a Find out due date. */
  short: 120,
  /** One blank of the Challenge card or a table's use case. */
  blank: 500,
  /** Players at one table. */
  players: 30,
  /** The facilitator's broadcast banner. */
  banner: 280,
});

/** A plain object (not null, not an array). */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An empty record for keys that come from outside, such as table ids. Ids like "constructor" and
 * "__proto__" are valid, so records keyed by them must not inherit from Object.prototype.
 */
export const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** A record's own value for a key; never an inherited one. */
export const own = <T>(rec: Readonly<Record<string, T>> | null | undefined, key: string): T | undefined =>
  rec && Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;

/**
 * A finite number from a number or a numeric string, else the default. Stricter than the companion's
 * Number(v), which reads null, "", true, and [5] as numbers.
 */
export function num(v: unknown, d: number): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : d;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  }
  return d;
}

/** An integer clamped to [min, max], from num(). */
export const int = (v: unknown, d: number, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number =>
  Math.min(max, Math.max(min, Math.trunc(num(v, d))));

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date as YYYY-MM-DD, or "". The companion checks only the shape. */
export function isoDate(v: unknown): string {
  const s = str(v);
  const m = DATE_RE.exec(s);
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? s : "";
}

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

/** The span of four-digit UTC years, the only ones whose canonical form sorts as text and reads back. */
const FIRST_TIME = new Date(0).setUTCFullYear(0, 0, 1);
const LAST_TIME = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const isLeapYear = (y: number): boolean => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const daysInMonth = (y: number, month: number): number =>
  month === 2 && isLeapYear(y) ? 29 : (MONTH_DAYS[month - 1] ?? 0);

/**
 * An ISO 8601 timestamp in the canonical toISOString form, or "". Canonical timestamps sort as text,
 * which is how entries are ordered. Parsed here rather than by Date.parse, which rolls impossible dates
 * such as 30 February over on some engines and refuses them on others: every device must read a stored
 * time the same way, and read its own output back unchanged.
 */
export function isoTime(v: unknown): string {
  if (typeof v !== "string" || v.length > 40) return "";
  const m = TIME_RE.exec(v.trim());
  if (!m) return "";
  const n = (i: number): number => Number(m[i] ?? 0);
  const year = n(1);
  const month = n(2);
  const day = n(3);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return "";
  if (n(4) > 23 || n(5) > 59 || n(6) > 59 || n(9) > 23 || n(10) > 59) return "";
  const date = new Date(0);
  // setUTCFullYear keeps years 0 to 99 as written, where Date.UTC would read them as 1900 to 1999.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(n(4), n(5), n(6), Number((m[7] ?? "").padEnd(3, "0").slice(0, 3)));
  const t = date.getTime() - (m[8] === "-" ? -1 : 1) * (n(9) * 60 + n(10)) * 60_000;
  return t >= FIRST_TIME && t <= LAST_TIME ? new Date(t).toISOString() : "";
}

export const plural = (n: number, one: string, many?: string): string => `${n} ${n === 1 ? one : many || `${one}s`}`;

function capCodePoints(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = 0;
  let count = 0;
  for (const ch of s) {
    if (count === max) break;
    end += ch.length;
    count += 1;
  }
  return s.slice(0, end);
}

// Control characters (C0, DEL, C1) never reach the UI; lone surrogates become U+FFFD so text stays valid UTF-8.
const CONTROLS_EXCEPT_WHITESPACE = /[^\P{Cc}\s]/gu;
const CONTROLS_EXCEPT_NEWLINE_TAB = /[^\P{Cc}\n\t]/gu;
const LONE_SURROGATES = /\p{Cs}/gu;
const REPLACEMENT = String.fromCodePoint(0xfffd);

/** One line of text: whitespace runs become one space, controls go, trimmed and capped. Idempotent. */
export function cleanLine(v: unknown, max: number): string {
  // Controls go before whitespace runs close up: the other way round, "a \u0001 b" kept two spaces until read again.
  const s = str(v)
    .replace(CONTROLS_EXCEPT_WHITESPACE, "")
    .replace(/\s+/gu, " ")
    .replace(LONE_SURROGATES, REPLACEMENT)
    .trim();
  return capCodePoints(s, max).trimEnd();
}

/** Multi-line text: line breaks become \n, other controls go, trimmed and capped. Idempotent. */
export function cleanText(v: unknown, max: number): string {
  const s = str(v)
    .replace(/\r\n?/g, "\n")
    .replace(CONTROLS_EXCEPT_NEWLINE_TAB, "")
    .replace(LONE_SURROGATES, REPLACEMENT)
    .trim();
  return capCodePoints(s, max).trimEnd();
}

/** One line of at most `n` characters, ending in an ellipsis when cut (the companion's shortText). */
export function shortText(s: unknown, n = 64): string {
  const t = str(s).replace(/\s+/g, " ");
  const chars = [...t];
  return chars.length > n ? `${chars.slice(0, Math.max(0, n - 1)).join("")}…` : t;
}
