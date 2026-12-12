// A participant's device cut down to what the server sees: the same join, realtime token, documents, awareness, and
// suggestions as the participant page, without the web store's work on every change. A browser does that work on its
// own processor; the driver would do it once per simulated device. The knee search (--thin-participants) uses these so
// one machine can put more devices on the server than it could drive as full stores.
import { HocuspocusProvider, HocuspocusProviderWebsocket, WebSocketStatus } from "@hocuspocus/provider";
import { parseDocName, type DocRef } from "@gt/model";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { socketClass, type Device } from "./device.ts";
import { until } from "./lib.ts";

/** The web client's socket timing (apps/web/src/store/remote/hub.ts). */
const RETRY = { delay: 1000, minDelay: 500, maxDelay: 15_000, factor: 1.6, jitter: true, maxAttempts: 0 };
/** Realtime tokens are short-lived: fetch a new one this often. */
const TOKEN_REFRESH_MS = 4 * 60_000;

interface Opened {
  name: string;
  ref: DocRef;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  awareness: Awareness | null;
}

export class ThinParticipant {
  readonly opened: Opened[] = [];
  private socket: HocuspocusProviderWebsocket | null = null;
  private token = "";
  private tokenAt = 0;
  private live: Awareness | null = null;

  constructor(
    readonly device: Device,
    readonly workshopId: string,
  ) {}

  private async fetchToken(): Promise<Array<{ name: string }>> {
    const res = await this.device.api<{ token: string; docs: Array<{ name: string }> }>(
      "GET",
      `/api/workshops/${encodeURIComponent(this.workshopId)}/realtime-token`,
    );
    this.token = res.token;
    this.tokenAt = Date.now();
    return res.docs;
  }

  /** Opens every document the participant may read, on one socket, and waits until each has synced. */
  async open(timeoutMs = 60_000): Promise<void> {
    const [docs] = await Promise.all([
      this.fetchToken(),
      this.device.api("GET", `/api/workshops/${encodeURIComponent(this.workshopId)}`),
    ]);
    const socket = new HocuspocusProviderWebsocket({
      url: `${this.device.config.base.replace(/^http/, "ws")}/collab`,
      WebSocketPolyfill: socketClass(this.device),
      ...RETRY,
    });
    this.socket = socket;
    for (const { name } of docs) {
      const ref = parseDocName(name);
      if (!ref) continue;
      const doc = new Y.Doc();
      const awareness = ref.kind === "live" || ref.kind === "spotlight" ? new Awareness(doc) : null;
      if (ref.kind === "live") {
        awareness?.setLocalState({ view: "participant" });
        this.live = awareness;
      } else awareness?.setLocalState(null);
      const provider = new HocuspocusProvider({
        name,
        document: doc,
        awareness,
        websocketProvider: socket,
        token: async () => {
          if (Date.now() - this.tokenAt > TOKEN_REFRESH_MS) await this.fetchToken();
          return this.token;
        },
      });
      provider.attach();
      this.opened.push({ name, ref, doc, provider, awareness });
    }
    await until(() => this.isLive, timeoutMs, "the participant's documents to sync");
  }

  get isLive(): boolean {
    return (
      this.socket?.status === WebSocketStatus.Connected &&
      this.opened.length > 0 &&
      this.opened.every((o) => o.provider.isSynced)
    );
  }

  /** What the participant page has open, as the live document's awareness tells the room. */
  setView(view: string): void {
    this.live?.setLocalState({ view });
  }

  async suggest(tableId: string, kind: "find-out" | "parked", text: string): Promise<void> {
    await this.device.api("POST", `/api/workshops/${encodeURIComponent(this.workshopId)}/suggestions`, {
      tableId,
      kind,
      text,
    });
  }

  destroy(): void {
    for (const o of this.opened) o.provider.destroy();
    this.opened.length = 0;
    this.socket?.destroy();
    this.socket = null;
  }
}
