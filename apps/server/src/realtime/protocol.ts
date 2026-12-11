// The envelope of a Hocuspocus message, read before Hocuspocus sees it: the document address (a varint-prefixed
// UTF-8 string, `name` or `name\0sessionId`) and the message type that follows it.

import { parseDocName, type DocRef } from "@gt/model";

/**
 * Hocuspocus message types a client may send (MessageType in @hocuspocus/server). QueryAwareness (3) is not one:
 * the provider never sends it, since the server sends every awareness state when a document connection opens, and
 * each one would make the server encode every awareness state of the document again, for a message that costs
 * nothing to send.
 */
export const CLIENT_MESSAGE_TYPES: ReadonlySet<number> = new Set([
  0, // Sync
  1, // Awareness
  2, // Auth
  4, // SyncReply
  5, // Stateless
  7, // CLOSE
]);

/** Sync and SyncReply: the messages that can carry document updates. */
export const isSyncMessageType = (type: number): boolean => type === 0 || type === 4;

/** The longest address accepted: a document name (at most 137 bytes) and a session id. */
const MAX_ADDRESS_BYTES = 256;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface MessageEnvelope {
  /** The document name, without the session id. */
  name: string;
  ref: DocRef;
  type: number;
}

/** Reads an unsigned varint as lib0 writes it, or null past the end or beyond 2^31. */
function readVarUint(data: Uint8Array, offset: number): [value: number, next: number] | null {
  let value = 0;
  let shift = 0;
  for (let i = offset; i < data.length && shift < 32; i += 1) {
    const byte = data[i]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value <= 0x7fffffff ? [value, i + 1] : null;
    shift += 7;
  }
  return null;
}

/**
 * The address and type of a client message, or null when the message is not one a well-behaved provider sends:
 * an address that is not valid UTF-8 or not a document name of this app, or a type clients do not send. Hocuspocus
 * keys its per-socket state by the raw address and prints it in warnings, so only checked addresses reach it.
 */
export function readEnvelope(data: Uint8Array): MessageEnvelope | null {
  const length = readVarUint(data, 0);
  if (!length) return null;
  const [size, start] = length;
  if (size === 0 || size > MAX_ADDRESS_BYTES || start + size > data.length) return null;
  let address: string;
  try {
    address = decoder.decode(data.subarray(start, start + size));
  } catch {
    return null;
  }
  const separator = address.indexOf("\0");
  const name = separator === -1 ? address : address.slice(0, separator);
  if (separator !== -1 && !SESSION_ID_RE.test(address.slice(separator + 1))) return null;
  const ref = parseDocName(name);
  if (!ref) return null;
  const type = readVarUint(data, start + size);
  if (!type || !CLIENT_MESSAGE_TYPES.has(type[0])) return null;
  return { name, ref, type: type[0] };
}
