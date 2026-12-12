// Writes a device's UI does not offer, sent the way a person could send them: over the page's own realtime
// socket, with the device's own session. The server's answer comes back on the same socket.

import { expect, type Device } from "./room.ts";
import { AUTH, MSG, authMessage, readMessage, updateMessage, type WireMessage } from "./wire.ts";

/** The server's answer about one document among the frames a device received from an index on. */
function answerAfter(d: Device, from: number, doc: string): WireMessage | null {
  for (let i = from; i < d.frames.length; i += 1) {
    const f = d.frames[i]!;
    if (f.sent) continue;
    const m = readMessage(f.data);
    if (!m || m.doc !== doc) continue;
    if (m.type === MSG.syncStatus || m.type === MSG.close) return m;
    if (m.type === MSG.auth && m.authType === AUTH.permissionDenied) return m;
  }
  return null;
}

async function answer(d: Device, from: number, doc: string): Promise<WireMessage> {
  let got: WireMessage | null = null;
  await expect
    .poll(() => (got = answerAfter(d, from, doc)), { message: `the server answers ${d.label} about ${doc}` })
    .not.toBeNull();
  return got!;
}

/**
 * Send an update for a document the page has open. Resolves with the server's answer: a sync status (saved or
 * not), or the document's close.
 */
export async function tryUpdate(d: Device, doc: string, update: Uint8Array): Promise<WireMessage> {
  const from = d.frames.length;
  await d.sendRaw(updateMessage(doc, update));
  return answer(d, from, doc);
}

/**
 * Open a document the page does not have open, with the device's own realtime token, and send an update for it
 * at once. Resolves with the server's answer: for a document the device may not open, the refusal.
 */
export async function tryOpenAndUpdate(d: Device, wid: string, doc: string, update: Uint8Array): Promise<WireMessage> {
  const res = await d.get(`/api/workshops/${wid}/realtime-token`);
  expect(res.ok(), "the device has a realtime token").toBe(true);
  const { token } = (await res.json()) as { token: string };
  const from = d.frames.length;
  await d.sendRaw(authMessage(doc, token));
  await d.sendRaw(updateMessage(doc, update));
  return answer(d, from, doc);
}
