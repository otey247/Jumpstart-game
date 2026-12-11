// What the realtime server and the web client agree on beyond the documents themselves: why the server closes
// a connection or refuses one, which awareness fields reach other devices, and which copy of a duplicated entry
// stays (docs/architecture.md, "Realtime").

import { isId } from "./ids.ts";
import type { Role } from "./permissions.ts";
import { LIMITS, cleanLine, isRecord, own } from "./text.ts";
import type { EntryHome } from "./ydoc.ts";

// ---------------------------------------------------------------- closing a connection

/** Why the server closed a realtime connection. */
export type RealtimeCloseKind =
  "session-ended" | "access-changed" | "update-refused" | "document-deleted" | "too-many-messages";

export interface RealtimeClose {
  /** WebSocket close code, in the 4000 to 4999 range applications may use. */
  code: number;
  /** Stable reason token. A document-level close carries only this, so it identifies the kind on its own. */
  reason: RealtimeCloseKind;
}

/**
 * The server's close events. Session ended, access changed, and too many messages close the whole socket with
 * the code and the reason. Update refused and document deleted close one document's connection: the provider
 * reports those with code 1000 and this reason, so tell them apart by `reason` (realtimeCloseKind does).
 */
export const REALTIME_CLOSE = Object.freeze({
  /** The session ended (sign-out, code revoked, table deleted, expiry): sign in or join again. */
  sessionEnded: Object.freeze({ code: 4001, reason: "session-ended" }),
  /** Access was recomputed (archived, reactivated, membership changed): reconnect with a fresh token. */
  accessChanged: Object.freeze({ code: 4002, reason: "access-changed" }),
  /**
   * The server refused an update from this device: it broke a rule of its document, was larger than
   * REALTIME_LIMITS allows, or would cost the server too much to apply. The document on the server is unchanged.
   */
  updateRefused: Object.freeze({ code: 4003, reason: "update-refused" }),
  /** The document's table or workshop was deleted. */
  documentDeleted: Object.freeze({ code: 4004, reason: "document-deleted" }),
  /**
   * The device went over a budget: it sent messages, or updates costly to apply, faster than the server takes
   * them, opened too many connections, or stopped reading what it asked for. It may reconnect after a pause.
   */
  tooManyMessages: Object.freeze({ code: 4029, reason: "too-many-messages" }),
} as const satisfies Record<string, RealtimeClose>);

const CLOSE_KINDS: readonly RealtimeClose[] = Object.values(REALTIME_CLOSE);

/** The kind of a close event from the server, by code and then by reason, or null for any other close. */
export function realtimeCloseKind(
  event: { code?: unknown; reason?: unknown } | null | undefined,
): RealtimeCloseKind | null {
  if (!event) return null;
  const byCode = CLOSE_KINDS.find((c) => c.code === event.code);
  if (byCode) return byCode.reason;
  const byReason = CLOSE_KINDS.find((c) => c.reason === event.reason);
  return byReason ? byReason.reason : null;
}

/** What to tell the person when the server closes a connection, in the app's voice. */
export const REALTIME_CLOSE_MESSAGES: Readonly<Record<RealtimeCloseKind, string>> = Object.freeze({
  "session-ended": "Sign in again to sync.",
  "access-changed": "Your access changed. Reconnecting.",
  "update-refused":
    "A change from this device couldn't be saved, so this part of the workshop stopped syncing here. Reload to get the latest version.",
  "document-deleted": "This table or workshop was deleted.",
  "too-many-messages": "Too many changes at once. Reconnecting.",
});

/**
 * The largest update the server applies, in bytes: an incremental update, and a sync step 2 (what a device changed
 * while away). Anything larger is refused with `update-refused`; a client batches its writes under them.
 */
export const REALTIME_LIMITS = Object.freeze({
  updateBytes: 256 * 1024,
  syncStep2Bytes: 1024 * 1024,
});

// ---------------------------------------------------------------- refusing a connection

/** Why the server refused to open a document (the provider's authenticationFailed reason). */
export type RealtimeAuthFailure = "token-invalid" | "session-ended" | "no-access" | "unavailable";

export const REALTIME_AUTH_FAILURE = Object.freeze({
  /** The token is expired, malformed, or signed with an unknown key: fetch a new one and authenticate again. */
  tokenInvalid: "token-invalid",
  /** The session behind the token has ended: sign in or join again. */
  sessionEnded: "session-ended",
  /** The viewer cannot open this document, or it does not exist: stop opening it. */
  noAccess: "no-access",
  /**
   * The server could not open the document just now: its database did not answer, or the stored document would
   * cost more to load than the server allows, until an operator repairs it. Try again later, backing off.
   */
  unavailable: "unavailable",
} as const satisfies Record<string, RealtimeAuthFailure>);

const AUTH_FAILURES: readonly string[] = Object.values(REALTIME_AUTH_FAILURE);

export const isRealtimeAuthFailure = (reason: unknown): reason is RealtimeAuthFailure =>
  typeof reason === "string" && AUTH_FAILURES.includes(reason);

// ---------------------------------------------------------------- awareness

/** Who a connection is, as the server knows it. The server writes it into every awareness state. */
export interface AwarenessUser {
  /**
   * The same for every device of one person in this workshop, and opaque: it says nothing about the person's
   * session. Presence counts people by it.
   */
  id: string;
  name: string;
  role: Role;
  /** A guest's table (a scribe's own, or the one a participant follows), a staff scribe's only table, or null. */
  tableId: string | null;
}

/**
 * Fields a device may set in its awareness state besides `user`, and the value each takes. Anything else is
 * dropped by the server before other devices see it.
 * - `color`: a CSS hex color such as "#1a2b3c".
 * - `view`: a short view name such as "log" or "board" (letters, digits, and dashes).
 * - `editing`: the id of the entry being edited, or null.
 * - `typing`: whether the person is typing.
 */
export const AWARENESS_FIELDS = Object.freeze(["color", "view", "editing", "typing"] as const);
export type AwarenessField = (typeof AWARENESS_FIELDS)[number];

export interface AwarenessState {
  user: AwarenessUser;
  color?: string;
  view?: string;
  editing?: string | null;
  typing?: boolean;
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
/** The shape of an awareness `view`: a short view name such as "log", "room", or "spotlight". */
export const AWARENESS_VIEW_RE = /^[a-z0-9-]{1,32}$/;

/**
 * An awareness state as other devices may see it: the server's `user`, whatever the device claimed, plus the
 * allowed fields that have the right shape. Never throws.
 */
export function sanitizeAwarenessState(state: unknown, user: AwarenessUser): AwarenessState {
  const out: AwarenessState = {
    user: {
      id: isId(user.id) ? user.id : "",
      name: cleanLine(user.name, LIMITS.name),
      role: user.role,
      tableId: isId(user.tableId) ? user.tableId : null,
    },
  };
  if (!isRecord(state)) return out;
  const color = own(state, "color");
  if (typeof color === "string" && COLOR_RE.test(color)) out.color = color;
  const view = own(state, "view");
  if (typeof view === "string" && AWARENESS_VIEW_RE.test(view)) out.view = view;
  const editing = own(state, "editing");
  if (editing === null || isId(editing)) out.editing = editing;
  const typing = own(state, "typing");
  if (typeof typing === "boolean") out.typing = typing;
  return out;
}

// ---------------------------------------------------------------- duplicated entries

/**
 * Whether copy `a` of an entry is shown over copy `b`: the confidential copy first, then the lowest table id. The
 * same rule materialize applies, so the copy the server keeps is the one every device already shows.
 */
export const entryCopyShownOver = (a: EntryHome, b: EntryHome): boolean =>
  a.confidential !== b.confidential ? a.confidential : a.tableId < b.tableId;

/**
 * The copy of an entry that stays when concurrent moves left it in several documents, or null for none. The
 * others are left over and can be deleted.
 */
export function keptEntryCopy<T extends EntryHome>(copies: readonly T[]): T | null {
  let kept: T | null = null;
  for (const copy of copies) if (!kept || entryCopyShownOver(copy, kept)) kept = copy;
  return kept;
}
