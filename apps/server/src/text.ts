/** Longest name the app keeps: workshop titles, table names, display names (docs/architecture.md, "Domain model"). */
export const NAME_MAX = 120;

// Control characters and the Unicode line and paragraph separators never belong in a one-line name.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** A one-line name: control characters removed, runs of whitespace collapsed, trimmed, and capped. */
export function cleanName(value: string, max = NAME_MAX): string {
  return value.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** Emails are compared and stored in lower case. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** The part of an email address after the last @, lower case. */
export const emailDomain = (email: string): string => email.slice(email.lastIndexOf("@") + 1).toLowerCase();
