// How the connection's facts map to the status a person sees, and what each close or refusal from the server
// means for this device. Pure functions: the store gathers the facts and acts on the answers.

import { isRealtimeAuthFailure, realtimeCloseKind } from "@gt/model";
import type { SyncStatus } from "../types.ts";

export type SocketState = "connecting" | "connected" | "disconnected";

export interface ConnectionFacts {
  /** The session behind this device ended (sign-out elsewhere, revoked code, expiry). */
  sessionEnded: boolean;
  /** The browser says it is online (navigator.onLine and its events). */
  online: boolean;
  /** The socket failed to connect several times in a row. It keeps trying in the background. */
  gaveUp: boolean;
  socket: SocketState;
  /** Every document this store has open has synced on the current connection. */
  allSynced: boolean;
  /** This store has been live at least once. */
  everLive: boolean;
}

/**
 * - session-ended: the session ended; local data stays until the person signs in again.
 * - offline: the browser is offline, or the server has not answered for a while.
 * - live: connected, and every open document has synced.
 * - connecting until the first full sync, reconnecting after it.
 */
export function statusOf(f: ConnectionFacts): SyncStatus {
  if (f.sessionEnded) return "session-ended";
  if (!f.online || f.gaveUp) return "offline";
  if (f.socket === "connected" && f.allSynced) return "live";
  return f.everLive ? "reconnecting" : "connecting";
}

/** Failed connection attempts in a row after which the status says offline. */
export const GIVE_UP_AFTER = 4;

/** What a close of the whole socket means. */
export type SocketCloseAction =
  { kind: "session-ended" } | { kind: "access-changed" } | { kind: "back-off"; ms: number } | { kind: "reconnect" };

/** How long to wait after "too many messages" before connecting again. */
export const BACK_OFF_MS = 4000;

export function socketCloseAction(event: { code?: unknown; reason?: unknown } | null | undefined): SocketCloseAction {
  switch (realtimeCloseKind(event)) {
    case "session-ended":
      return { kind: "session-ended" };
    case "access-changed":
      return { kind: "access-changed" };
    case "too-many-messages":
      return { kind: "back-off", ms: BACK_OFF_MS };
    default:
      // Server restarts (1012), invalid messages (1008), network drops: the socket reconnects by itself.
      return { kind: "reconnect" };
  }
}

/** What a close of one document means: the server refused an update, or deleted the document. Null otherwise. */
export function docCloseAction(
  event: { code?: unknown; reason?: unknown } | null | undefined,
): "refused" | "deleted" | null {
  const kind = realtimeCloseKind(event);
  if (kind === "update-refused") return "refused";
  if (kind === "document-deleted") return "deleted";
  return null;
}

/** What to do when the server refuses to open a document. */
export type AuthAction = "retry-token" | "session-ended" | "no-access" | "retry-later";

export function authFailureAction(reason: unknown): AuthAction {
  if (!isRealtimeAuthFailure(reason)) return "retry-later";
  switch (reason) {
    case "token-invalid":
      return "retry-token";
    case "session-ended":
      return "session-ended";
    case "no-access":
      return "no-access";
    case "unavailable":
      return "retry-later";
  }
}
