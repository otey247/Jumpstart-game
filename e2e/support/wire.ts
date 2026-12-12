// The realtime wire as a device sees it, for the multi-user specs: Hocuspocus messages over the one multiplexed
// socket. Every message starts with the document name (a lib0 var string) and a message type (a var uint); sync
// messages then carry a y-protocols sync type and a Yjs update. These helpers read frames the browser received or
// sent, and build messages a test sends over a page's own socket to try a write the page's UI does not offer.

import * as Y from "yjs";

/** Hocuspocus message types (MessageType in @hocuspocus/common). */
export const MSG = Object.freeze({
  sync: 0,
  awareness: 1,
  auth: 2,
  queryAwareness: 3,
  stateless: 5,
  close: 7,
  syncStatus: 8,
  ping: 9,
  pong: 10,
});

/** y-protocols sync message types. */
export const SYNC = Object.freeze({ step1: 0, step2: 1, update: 2 });

/** Hocuspocus auth message types. */
export const AUTH = Object.freeze({ token: 0, permissionDenied: 1, authenticated: 2 });

// ---------------------------------------------------------------- lib0 encoding

class Writer {
  private readonly bytes: number[] = [];
  uint(n: number): this {
    let v = n;
    while (v > 0x7f) {
      this.bytes.push(0x80 | (v & 0x7f));
      v = Math.floor(v / 128);
    }
    this.bytes.push(v & 0x7f);
    return this;
  }
  data(b: Uint8Array): this {
    this.uint(b.length);
    for (const x of b) this.bytes.push(x);
    return this;
  }
  string(s: string): this {
    return this.data(new TextEncoder().encode(s));
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}
  get left(): number {
    return this.buf.length - this.pos;
  }
  uint(): number {
    let n = 0;
    let mult = 1;
    for (;;) {
      if (this.pos >= this.buf.length) throw new RangeError("Unexpected end of message");
      const b = this.buf[this.pos++]!;
      n += (b & 0x7f) * mult;
      if (b < 0x80) return n;
      mult *= 128;
      if (mult > 2 ** 53) throw new RangeError("Integer out of range");
    }
  }
  data(): Uint8Array {
    const len = this.uint();
    if (len > this.left) throw new RangeError("Unexpected end of message");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  string(): string {
    return new TextDecoder().decode(this.data());
  }
}

// ---------------------------------------------------------------- reading messages

export interface WireMessage {
  doc: string;
  type: number;
  /** For sync messages: the y-protocols sync type. */
  syncType?: number;
  /** For sync status messages: whether the server applied the update. */
  saved?: boolean;
  /** For auth messages: the auth message type and its text (the scope or the refusal's reason). */
  authType?: number;
  authText?: string;
  /** For close messages: the reason. */
  reason?: string;
}

/** Reads a frame's message head, or null for frames that are not Hocuspocus document messages (ping, pong). */
export function readMessage(frame: Uint8Array): WireMessage | null {
  if (frame.length <= 1) return null;
  try {
    const r = new Reader(frame);
    const doc = r.string();
    const type = r.uint();
    const m: WireMessage = { doc, type };
    if (type === MSG.sync) m.syncType = r.uint();
    else if (type === MSG.syncStatus) m.saved = r.uint() === 1;
    else if (type === MSG.auth) {
      m.authType = r.uint();
      if (r.left > 0) m.authText = r.string();
    } else if (type === MSG.close && r.left > 0) m.reason = r.string();
    return m;
  } catch {
    return null;
  }
}

export interface AwarenessState {
  clientId: number;
  clock: number;
  /** The state as JSON text; "null" when the client left. */
  json: string;
}

/** The client states an awareness message carries. */
export function readAwareness(frame: Uint8Array): { doc: string; states: AwarenessState[] } | null {
  try {
    const r = new Reader(frame);
    const doc = r.string();
    if (r.uint() !== MSG.awareness) return null;
    const inner = new Reader(r.data());
    const states: AwarenessState[] = [];
    const n = inner.uint();
    for (let i = 0; i < n; i += 1) states.push({ clientId: inner.uint(), clock: inner.uint(), json: inner.string() });
    return { doc, states };
  } catch {
    return null;
  }
}

/** The Yjs update a sync step 2 or update message carries, or null for any other frame. */
export function readSyncUpdate(frame: Uint8Array): { doc: string; syncType: number; update: Uint8Array } | null {
  try {
    const r = new Reader(frame);
    const doc = r.string();
    if (r.uint() !== MSG.sync) return null;
    const syncType = r.uint();
    if (syncType !== SYNC.step2 && syncType !== SYNC.update) return null;
    return { doc, syncType, update: r.data() };
  } catch {
    return null;
  }
}

/**
 * A document as one device holds what the server sent it: every sync step 2 and update the device received for
 * that document, applied in order. For a device that never writes the document, this is the server's copy as far
 * as it reached the device.
 */
export function receivedDoc(frames: ReadonlyArray<{ sent: boolean; data: Uint8Array }>, name: string): Y.Doc {
  const doc = new Y.Doc();
  for (const f of frames) {
    if (f.sent) continue;
    const m = readSyncUpdate(f.data);
    if (m && m.doc === name) Y.applyUpdate(doc, m.update);
  }
  return doc;
}

/** A table's stored Spotlight, as one change brought it to a device. */
export interface StoredSpotlight {
  /** When the device received the change (ms since the epoch). */
  at: number;
  phase: string;
  /** When the timed phase ends, in server time (ms since the epoch). */
  endsAt: number;
  card: string | null;
}

/** Each change to the stored Spotlight phase or timer that reached a device, in order. */
export function spotlightHistory(
  frames: ReadonlyArray<{ at: number; sent: boolean; data: Uint8Array }>,
  name: string,
): StoredSpotlight[] {
  const doc = new Y.Doc();
  const out: StoredSpotlight[] = [];
  for (const f of frames) {
    if (f.sent) continue;
    const m = readSyncUpdate(f.data);
    if (!m || m.doc !== name) continue;
    Y.applyUpdate(doc, m.update);
    const sp = doc.getMap("spotlight");
    const current = sp.get("current") as { key?: unknown } | null | undefined;
    const next: StoredSpotlight = {
      at: f.at,
      phase: String(sp.get("phase") ?? ""),
      endsAt: Number(sp.get("endsAt") ?? 0),
      card: typeof current?.key === "string" ? current.key : null,
    };
    const last = out[out.length - 1];
    if (!last || last.phase !== next.phase || last.endsAt !== next.endsAt || last.card !== next.card) out.push(next);
  }
  doc.destroy();
  return out;
}

/** When a device sent updates (not its sync step 2) for a document. */
export function updatesSent(
  frames: ReadonlyArray<{ at: number; sent: boolean; data: Uint8Array }>,
  name: string,
): number[] {
  return frames
    .filter((f) => {
      if (!f.sent) return false;
      const m = readSyncUpdate(f.data);
      return m !== null && m.doc === name && m.syncType === SYNC.update;
    })
    .map((f) => f.at);
}

/** Whether a frame holds this text, as UTF-8 bytes. Yjs writes strings as UTF-8, so a note's text shows as is. */
export function frameHolds(frame: Uint8Array, text: string): boolean {
  return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).includes(Buffer.from(text, "utf8"));
}

// ---------------------------------------------------------------- building messages

/** A sync update message for one document: what a provider sends when its document changes. */
export function updateMessage(doc: string, update: Uint8Array): Uint8Array {
  return new Writer().string(doc).uint(MSG.sync).uint(SYNC.update).data(update).done();
}

/** An auth message with a realtime token, as a provider opens a document with. */
export function authMessage(doc: string, token: string): Uint8Array {
  return new Writer().string(doc).uint(MSG.auth).uint(AUTH.token).string(token).done();
}

/** Entry fields as the companion writes a note, with plain values. */
export interface NoteFields {
  id: string;
  table: string;
  text: string;
  session?: string;
  type?: string;
  card?: string | null;
  lens?: string | null;
  confidential?: boolean;
}

/**
 * A Yjs update that adds one note to a table document's `entries` map, from a fresh Yjs client, as a device would
 * send it. It depends on nothing in the document, so a server that accepts it applies it at once.
 */
export function noteUpdate(note: NoteFields): Uint8Array {
  const doc = new Y.Doc();
  const record: Record<string, unknown> = {
    at: new Date().toISOString(),
    session: note.session ?? "current-state",
    table: note.table,
    card: note.card === undefined ? "W1" : note.card,
    action: null,
    lens: note.lens === undefined ? "workflow" : note.lens,
    type: note.type ?? "answer",
    fromType: null,
    outcome: "answered",
    text: note.text,
    who: "",
    tag: null,
    confidential: note.confidential ?? false,
    starred: false,
    link: null,
    askWho: "",
    owner: "",
    due: "",
    group: "",
    how: "",
    result: "",
    source: "log",
  };
  doc.getMap("entries").set(note.id, new Y.Map(Object.entries(record)));
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

/** A Yjs update that renames the workshop in its `meta` document. */
export function clientUpdate(client: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap("workshop").set("client", client);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

/** A Yjs update that sets the room banner in a workshop's `live` document. */
export function bannerUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  const banner = doc.getMap("banner");
  banner.set("text", text);
  banner.set("by", "Forced");
  banner.set("at", new Date().toISOString());
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}
