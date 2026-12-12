// The realtime server: Hocuspocus inside the Fastify process (docs/architecture.md, "Realtime").
//
// The HTTP server hands `/collab` upgrades to `handleUpgrade`. Each socket carries one provider connection per
// document. Every document connection is authorized on its own, from the token and the database; every update a
// client sends is checked before it is applied; documents are stored in Postgres, merged with what is stored. The
// REST API reaches the server through `bridge` (access changes, deletions, presence, shutdown) and `documents`
// (server-side reads and writes).

import type { IncomingMessage } from "node:http";
import { monitorEventLoopDelay, performance, type IntervalHistogram } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  Hocuspocus,
  type beforeHandleAwarenessPayload,
  type beforeHandleMessagePayload,
  type afterHandleMessagePayload,
  type beforeSyncPayload,
  type beforeUnloadDocumentPayload,
  type connectedPayload,
  type Connection,
  type Document,
  type Extension,
  type onAuthenticatePayload,
  type onLoadDocumentPayload,
  type onStoreDocumentPayload,
  type WebSocketLike,
} from "@hocuspocus/server";
import type { FastifyBaseLogger } from "fastify";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import * as Y from "yjs";
import {
  docName,
  entryIdOfKey,
  MAP,
  orphanedEdits,
  parseDocName,
  REALTIME_CLOSE,
  sanitizeAwarenessState,
  tableDocRefs,
  writeLateFields,
  writeTablesRegistry,
  type DocRef,
  type EntryHome,
  type RealtimeClose,
  type Role,
} from "@gt/model";
import type { AdminAccessAuditor } from "../access.ts";
import type { Config } from "../config.ts";
import { idHashFromHandle, sessionHandle } from "../crypto.ts";
import type { Db } from "../db/pool.ts";
import { DocumentFull, WorkshopFull } from "../http/errors.ts";
import { addressKey } from "../http/rate-limits.ts";
import { pathOf } from "../http/security.ts";
import { TokenBucket } from "../token-bucket.ts";
import { listTables } from "../workshops/queries.ts";
import {
  authFailure,
  DEFAULT_AUTH_SETTINGS,
  isAuthFailure,
  RealtimeAuth,
  revocationKeys,
  type AuthSettings,
  type Viewer,
} from "./auth.ts";
import { countConnection, emptyPresence, type PresenceSnapshot, type RealtimeBridge } from "./bridge.ts";
import {
  DEFAULT_DEDUPE_SETTINGS,
  DuplicateCleaner,
  isDedupeOrigin,
  movedInto,
  type DedupeSettings,
  type MovedIn,
} from "./dedupe.ts";
import { storedDoc, type DocumentService, type WriteOptions } from "./documents.ts";
import { KeyedLocks, type Release } from "./lock.ts";
import {
  DEFAULT_WORKSHOP_BOUNDS,
  noteGrowth,
  NOTHING_HELD,
  WorkshopCounts,
  type Bound,
  type EntryWrite,
  type Hold,
  type Totals,
  type WorkshopBounds,
} from "./bounds.ts";
import { Liveness, type LivenessSettings } from "./liveness.ts";
import { isSyncMessageType, readEnvelope } from "./protocol.ts";
import { processMemory, sendQueueBudget } from "./send-queue.ts";
import { byteLengthOf, clientAddress, refuseUpgrade } from "./sockets.ts";
import {
  COST_WEIGHTS,
  CostTracker,
  DOC_COST_BUDGET,
  DocumentCost,
  SERVER_WRITE_RESERVE,
  UPDATE_COST_BUDGET,
} from "./cost.ts";
import { DocumentStore, docNotes, loadableState, MERGE_ORIGIN, SEED_ORIGIN, type PersistResult } from "./store.ts";
import { inspectUpdate, MAX_STEP2_BYTES, MAX_UPDATE_BYTES, type UpdateProblem } from "./validate.ts";

/** The WebSocket endpoint. */
export const COLLAB_PATH = "/collab";

/** The origin of the late fields the server writes itself (watch): a change of its own, looked at by its next pass. */
const LATE_ORIGIN = Object.freeze({ source: "local", context: Object.freeze({ server: true }) });

/**
 * Largest WebSocket message accepted; ws closes the socket with 1009 above it. A sync step 2 of MAX_STEP2_BYTES fits,
 * with room for the message's document name and header.
 */
export const MAX_MESSAGE_BYTES = MAX_STEP2_BYTES + 4 * 1024;

/**
 * Largest message other than a sync message: an awareness update, a token, a stateless or a close message. A
 * provider's are well under 2 KiB, and each costs the server about the same, except that an awareness update's JSON
 * is parsed: about 9 ms for 1 MiB, against the 60 units its session pays for any message.
 */
const MAX_OTHER_MESSAGE_BYTES = 16 * 1024;

/** Awareness client ids one document connection may speak for (a device has one per tab, rarely more). */
const MAX_AWARENESS_CLIENTS = 4;

/**
 * What a socket may send for documents whose sync answer waits its turn: Hocuspocus holds those messages until the
 * answer is sent. A device's own are a few small updates typed meanwhile; its sync step 2 follows the answer.
 */
const MAX_HELD_MESSAGES = 1_000;
const MAX_HELD_BYTES = 4 * 1024 * 1024;

/** Once over its budget, the server closes sockets until what waits to be sent is under this share of it. */
const QUEUE_SHED_TO = 0.75;

/** Connections one socket may hold to one document: a provider opens each document once. */
const MAX_CONNECTIONS_PER_DOCUMENT = 4;

/**
 * Updates of one document that Hocuspocus may hold for one broadcast, and their bytes. It merges what it holds with
 * Y.mergeUpdates, whose time grows with the number of updates times the structs they hold: 6,000 small updates in
 * one event loop turn took 0.6 s to merge. Past either bound, the broadcast goes out at once. Each broadcast sends to
 * every connection of the document, so a smaller batch would cost more where hundreds of devices read it.
 */
const MAX_BATCHED_UPDATES = 256;
const MAX_BATCHED_BYTES = 64 * 1024;

/**
 * How long a document stays loaded after it loads, per unit of its cost T, however soon its last device leaves.
 * Loading it costs T again, and a device could otherwise make the server load it over and over by closing and
 * opening its only connection. 50 times the load's own time at the measured rate keeps that under about 2% of a
 * core per document: about 40 seconds for a document at its cost budget, and a second or two for a busy day's.
 */
const KEEP_LOADED_MS_PER_UNIT = 0.015;

/** The longest setTimeout delay; a later session expiry is checked again when it comes. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How soon a session expiry the database could not confirm is checked again. */
const EXPIRY_RETRY_MS = 30_000;
/** How often a refusal to load the same over-budget document is logged. */
const REFUSED_LOAD_LOG_MS = 60_000;
/** How often a document whose stores keep failing is logged again. */
const STORE_FAILURE_LOG_MS = 60_000;
/** How often shutdown tries again to store documents whose store failed. */
const SHUTDOWN_RETRY_MS = 1_000;
/**
 * How often the event loop's delay is sampled for `Realtime load`. Each sample is this interval plus the delay, so
 * the line reports the sample less this.
 */
const LOOP_DELAY_RESOLUTION_MS = 20;

/** Closes for a malformed message and for shutdown. Neither needs anything from the person, so the model omits them. */
const INVALID_MESSAGE = { code: 1008, reason: "invalid-message" } as const;
const SERVER_RESTARTING = { code: 1012, reason: "server-restarting" } as const;

/** A store failure, thrown to Hocuspocus as a plain object: the cause is logged here, without document content. */
const STORE_FAILED = Object.freeze({ reason: "store-failed" });
/** Refuses an unload, as a plain object Hocuspocus does not print. */
const KEEP_LOADED = Object.freeze({ reason: "not-stored" });
/** Load refusal for a document whose workshop or table is gone. */
const GONE = () => authFailure("no-access");

export interface Rate {
  /** Per second. */
  rate: number;
  burst: number;
}

/** The realtime server's settings; `LivenessSettings` decide when a socket whose device stopped answering is cut. */
export interface RealtimeSettings extends LivenessSettings {
  /** onStoreDocument debounce and its upper bound (docs/architecture.md: 2 seconds, at most 10). */
  debounceMs: number;
  maxDebounceMs: number;
  /** Sync messages (updates) one document connection may send. */
  syncMessages: Rate;
  /**
   * Sync step 1 messages one document connection may send. Each one makes the server encode what the device lacks
   * of the document; a provider sends one when it connects and when it resyncs.
   */
  step1Messages: Rate;
  /**
   * Estimated cost (cost.ts units) of the updates one session sends, over all its sockets, refused ones included,
   * and of every message it sends: a few percent of one core sustained (120,000 units a second is about 40 ms of
   * work), and a burst of two of the largest updates, room for the sync step 2s of a device back from time away.
   * Past it the socket closes.
   */
  sessionCost: Rate;
  /**
   * Estimated cost (cost.ts units) of the work one session's devices ask of the server without changing anything,
   * over all its sockets: answering their sync step 1s, and comparing a read-only device's sync step 2 with the
   * document. A device opening a workshop asks for every document at once; past the burst, answers wait their
   * turn, and a socket whose answers would wait longer than maxAnswerWaitMs closes.
   */
  answerCost: Rate;
  maxAnswerWaitMs: number;
  /** An applied update that took longer than this is logged; past maxUpdateMs its socket closes. */
  slowUpdateMs: number;
  maxUpdateMs: number;
  /** Messages of any kind, and bytes, one socket may send. */
  socketMessages: Rate;
  socketBytes: Rate;
  /**
   * Open sockets per client address (IPv6 per /64). A venue's devices often share one address: four rooms of 80
   * participants with their staff is about 360 sockets.
   */
  maxSocketsPerAddress: number;
  /**
   * Bytes a socket may have waiting to be sent: written to it and not confirmed by its device (`waiting`), so the
   * operating system's send buffer counts too. A device that asks for documents and stops reading would otherwise
   * make the server keep every reply; past this the socket closes.
   */
  maxBufferedBytes: number;
  /**
   * Bytes all sockets together may have waiting to be sent; 0 sizes it from the memory outside the heap
   * (send-queue.ts). Past it, the sockets holding the most close until the total is under three quarters of it.
   */
  maxQueuedBytes: number;
  /**
   * A socket holding more than this waiting to be sent gets its next sync answer once its device has taken enough
   * of it, in the order it asked. Each answer encodes up to a whole document.
   */
  answerQueueMark: number;
  /**
   * A socket with more than this waiting to be sent is pinged at once, not at the next check, so the server learns
   * how much its device has taken as soon as the device can say. A device that has not said for confirmGraceMs is
   * the first to go when all sockets together pass their budget.
   */
  confirmMark: number;
  confirmGraceMs: number;
  /** How often the server measures what waits to be sent, and lets waiting sync answers go. */
  queueCheckMs: number;
  /** Document connections one socket may hold (a device opens each document of a workshop once). */
  maxDocumentConnections: number;
  /**
   * Hocuspocus's own timeout: it ends a socket that sends no message for this long, checked as often, and one that
   * has not authenticated this long after it opened. `checkSockets` keeps it from ending a socket whose device still
   * answers pings.
   */
  idleTimeoutMs: number;
  /** How long a closed socket may take to finish its close handshake before it is cut. */
  closeGraceMs: number;
  /** How long after a device authenticates its documents are treated as still syncing. */
  authSettleMs: number;
  /** The longest shutdown waits for stores. */
  shutdownMs: number;
  /** How often documents whose last store failed are stored again. */
  retryStoresMs: number;
  /** How often the server logs its load (`Realtime load`) while it holds sockets or documents. */
  loadLogMs: number;
  auth: AuthSettings;
  dedupe: DedupeSettings;
}

export const DEFAULT_REALTIME_SETTINGS: RealtimeSettings = {
  debounceMs: 2_000,
  maxDebounceMs: 10_000,
  syncMessages: { rate: 60, burst: 300 },
  step1Messages: { rate: 2, burst: 10 },
  sessionCost: { rate: 120_000, burst: 2 * UPDATE_COST_BUDGET },
  answerCost: { rate: 120_000, burst: 2 * UPDATE_COST_BUDGET },
  maxAnswerWaitMs: 10_000,
  slowUpdateMs: 100,
  maxUpdateMs: 500,
  socketMessages: { rate: 500, burst: 3_000 },
  socketBytes: { rate: 4 * 1024 * 1024, burst: 32 * 1024 * 1024 },
  maxSocketsPerAddress: 600,
  maxBufferedBytes: 16 * 1024 * 1024,
  maxQueuedBytes: 0,
  answerQueueMark: 1024 * 1024,
  confirmMark: 16 * 1024,
  confirmGraceMs: 2_000,
  queueCheckMs: 100,
  maxDocumentConnections: 1_000,
  // A dropped device's socket is cut 6 to 8 seconds after the drop, unless data sent before it may still be reaching
  // it at 128 kbit/s; a device has at least 5 seconds to answer a ping.
  pingIntervalMs: 2_000,
  answerMs: 5_000,
  slowNetworkBytesPerSecond: 16 * 1024,
  // Checked as often: 60 to 120 seconds of silence, or 60 to 120 seconds to authenticate.
  idleTimeoutMs: 60_000,
  closeGraceMs: 2_000,
  authSettleMs: 2_000,
  shutdownMs: 20_000,
  retryStoresMs: 30_000,
  loadLogMs: 60_000,
  auth: DEFAULT_AUTH_SETTINGS,
  dedupe: DEFAULT_DEDUPE_SETTINGS,
};

export type RealtimeOverrides = Partial<Omit<RealtimeSettings, "auth" | "dedupe">> & {
  auth?: Partial<AuthSettings>;
  dedupe?: Partial<DedupeSettings>;
};

type ClientConnection = ReturnType<Hocuspocus["handleConnection"]>;

/** One WebSocket and its document connections. */
interface SocketEntry {
  readonly ws: WebSocket;
  client: ClientConnection | null;
  /** Document connections set up on this socket. */
  readonly connections: Set<Connection>;
  readonly messages: TokenBucket;
  readonly bytes: TokenBucket;
  closing: boolean;
  /** More was waiting to be sent than a socket may hold: nothing more is sent, and the socket closes. */
  overflowed: boolean;
  kill: NodeJS.Timeout | null;
  /** The sessions with a document connection on this socket. */
  readonly sessions: Set<string>;
  /** Whether its device still answers (liveness.ts). */
  readonly liveness: Liveness;
  /** Sync answers waiting for the socket to take what was sent before them, in the order they were asked for. */
  readonly answerWaits: AnswerWait[];
  /** An answer was let go this turn of the event loop: the next waits until it is counted in what the socket holds. */
  releasing: boolean;
  /**
   * Per document with a sync answer that waits, here or for its session's budget: what the device sent for it
   * meanwhile, which Hocuspocus holds until the answer is sent.
   */
  readonly waitingDocs: Map<string, HeldMessages>;
  /** The sums over `waitingDocs`. */
  heldMessages: number;
  heldBytes: number;
}

/** A sync answer that waits for its socket to take what was sent before it. */
interface AnswerWait {
  readonly resolve: () => void;
  readonly reject: (close: RealtimeClose) => void;
  /** When the server gives up on the socket: set once the answer is first in line, from what the socket holds. */
  deadline: number | null;
}

/** The answers of one document connection that wait, and the messages for that document held behind them. */
interface HeldMessages {
  waits: number;
  messages: number;
  bytes: number;
}

/** A session with document connections: its cost budgets, and the timer that closes them when it expires. */
interface SessionEntry {
  readonly handle: string;
  readonly sockets: Set<SocketEntry>;
  /** What its updates cost, refused ones included. */
  readonly cost: TokenBucket;
  /** What the sync answers it asks for cost, and the document connections it opens. */
  readonly answers: TokenBucket;
  /** When it was last told to open a document later, logged at most once a minute: it may ask again and again. */
  refusedOpenAt: number;
  expiresAt: number;
  timer: NodeJS.Timeout | null;
}

/** What an accepted update was, for the log line when applying it turns out slow. Never its content. */
interface AcceptedUpdate {
  bytes: number;
  structs: number;
  estimate: number;
}

/** Hocuspocus context: the socket from the start, the viewer once the document connection is authorized. */
interface RealtimeContext {
  socket: SocketEntry;
  viewer?: Viewer;
  /** The revocation sequence the viewer was decided at. */
  authSeq?: number;
}

interface ConnectionState {
  budget: TokenBucket;
  step1: TokenBucket;
  /** The update accepted last, until it is applied. */
  accepted: AcceptedUpdate | null;
  /** Whether the device has sent its sync step 2: what it changed while away has arrived. */
  synced: boolean;
  /** The document lock held while one of its messages is applied. */
  release: Release | null;
  /** Room held in the workshop's bounds for the update accepted last, until it is applied. */
  held: (() => void) | null;
}

const viewerOf = (connection: Connection): Viewer | undefined => (connection.context as RealtimeContext).viewer;

/** The awareness client ids the server and every connection but `connection` speak for. */
function takenClients(document: Document, connection: Connection): Set<number> {
  const taken = new Set<number>([document.awareness.clientID]);
  for (const other of document.getConnections()) {
    if (other === connection) continue;
    for (const clientId of document.getClients(other)) taken.add(clientId as number);
  }
  return taken;
}

/** Whether `fn` changed the document. */
function changedBy(doc: Y.Doc, fn: () => void): boolean {
  let changed = false;
  const mark = () => {
    changed = true;
  };
  doc.on("update", mark);
  try {
    fn();
  } finally {
    doc.off("update", mark);
  }
  return changed;
}

export interface RealtimeDeps {
  config: Config;
  db: Db;
  adminAccess: AdminAccessAuditor;
  log: FastifyBaseLogger;
  /** How much a workshop may hold (bounds.ts); the import and merge routes check the same bounds. */
  bounds?: WorkshopBounds;
}

export class RealtimeServer {
  readonly hocuspocus: Hocuspocus;
  readonly documents: DocumentService;
  readonly bridge: RealtimeBridge;
  readonly store: DocumentStore;
  private readonly settings: RealtimeSettings;
  private readonly auth: RealtimeAuth;
  private readonly cleaner: DuplicateCleaner;
  /** What each workshop holds, against its bounds. */
  readonly counts: WorkshopCounts;
  private readonly wss: WebSocketServer;
  private readonly sockets = new Set<SocketEntry>();
  private readonly perAddress = new Map<string, number>();
  private readonly states = new WeakMap<Connection, ConnectionState>();
  /** Per loaded document: the bound on integrating it, kept as it changes (cost.ts). */
  private readonly costs = new WeakMap<Y.Doc, DocumentCost>();
  private readonly sessions = new Map<string, SessionEntry>();
  /** Per document name: when a refusal to load it was last logged. */
  private readonly refusedLoads = new Map<string, number>();
  /** Per document name whose last store failed: the failures in a row, and when one was last logged. */
  private readonly storeFailures = new Map<string, { count: number; loggedAt: number }>();
  /** Per loaded document: when it loaded, for KEEP_LOADED_MS_PER_UNIT. */
  private readonly loadedAt = new WeakMap<Y.Doc, number>();
  /** Per loaded document: the timer that unloads it, kept loaded after its last device left. */
  private readonly unloadTimers = new Map<Y.Doc, NodeJS.Timeout>();
  /** Per document: a client update is checked and applied, or the server writes, one at a time. */
  private readonly docLocks = new KeyedLocks<string>();
  /** Per workshop: tables registry rewrites, in order. */
  private readonly registryLocks = new KeyedLocks<string>();
  private readonly lastAuthAt = new Map<string, number>();
  private readonly writes = new Set<Promise<unknown>>();
  private readonly timers: NodeJS.Timeout[] = [];
  /** For `Realtime load`: the event loop's delay, the most sockets open, and the CPU time since the last line. */
  private readonly loopDelay: IntervalHistogram = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  private peakSockets = 0;
  /** Sockets cut since the last `Realtime load` line because their device stopped answering. */
  private droppedSockets = 0;
  /** What all sockets together may have waiting to be sent (maxQueuedBytes). */
  private readonly queueBudget: number;
  /**
   * What waits to be sent, over all sockets (`waiting`): measured every queueCheckMs, and counted up as the server
   * sends.
   */
  private queued = 0;
  /** For `Realtime load`: the most `queued` since the last line, and the sockets cut to keep it within budget. */
  private peakQueued = 0;
  private shedSockets = 0;
  private lastCpu = process.cpuUsage();
  private lastLoadAt = performance.now();
  private closing = false;
  private closed: Promise<void> | null = null;

  constructor(
    private readonly deps: RealtimeDeps,
    overrides: RealtimeOverrides = {},
  ) {
    this.settings = {
      ...DEFAULT_REALTIME_SETTINGS,
      ...overrides,
      auth: { ...DEFAULT_REALTIME_SETTINGS.auth, ...overrides.auth },
      dedupe: { ...DEFAULT_REALTIME_SETTINGS.dedupe, ...overrides.dedupe },
    };
    this.queueBudget =
      this.settings.maxQueuedBytes > 0 ? this.settings.maxQueuedBytes : sendQueueBudget(processMemory());
    this.store = new DocumentStore(deps.db, deps.config.retentionDays);
    this.auth = new RealtimeAuth(deps, this.settings.auth);
    this.counts = new WorkshopCounts({
      bounds: deps.bounds ?? DEFAULT_WORKSHOP_BOUNDS,
      stored: (workshopId) => this.store.totals(workshopId),
      warn: (obj, msg) => deps.log.warn(obj, msg),
    });
    this.documents = {
      read: (refs, fn) => this.read(refs, fn),
      write: (ref, fn, options) => this.track(this.write(ref, fn, options)),
      ensure: (ref) => this.ensure(ref),
      states: (refs) => this.encodedStates(refs),
      hold: (workshopId, adds) => this.counts.hold(workshopId, adds),
    };
    this.cleaner = new DuplicateCleaner(
      {
        db: deps.db,
        liveDoc: (name) => this.hocuspocus.documents.get(name) ?? null,
        snapshot: (ref) => storedDoc(this.store, ref),
        write: (ref, fn, options) => this.documents.write(ref, fn, options),
        store: (ref) => this.track(this.storeNow(ref)),
        settling: (workshopId) => this.settling(workshopId),
        warn: (obj, msg) => deps.log.warn(obj, msg),
      },
      this.settings.dedupe,
    );
    this.hocuspocus = new Hocuspocus({
      name: "ground-truth-live",
      quiet: true,
      // Hocuspocus ends a socket that sends nothing for this long, checked as often. `checkSockets` cuts a silent socket
      // far sooner and keeps this from ending one whose device still answers; it also stays the deadline for a socket
      // to authenticate.
      timeout: this.settings.idleTimeoutMs,
      debounce: this.settings.debounceMs,
      maxDebounce: this.settings.maxDebounceMs,
      unloadImmediately: true,
      // A participant opens three documents per table plus three for the workshop: up to 153 at once.
      maxPendingDocuments: 200,
      maxUnauthenticatedQueueMessages: 2_000,
      maxUnauthenticatedQueueSize: 4 * 1024 * 1024,
      // Updates of one event loop turn go out together, merged; see MAX_BATCHED_UPDATES for the count.
      flushMaxBytes: MAX_BATCHED_BYTES,
      extensions: [this.extension()],
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
    this.bridge = this.createBridge();

    const every = (ms: number, fn: () => void) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(this.settings.pingIntervalMs, () => this.checkSockets());
    every(this.settings.queueCheckMs, () => this.measureQueue());
    every(this.settings.retryStoresMs, () => {
      this.retryStores();
      this.pruneAuthTimes();
      this.pruneSessions();
    });
    this.loopDelay.enable();
    every(this.settings.loadLogMs, () => this.logLoad());
  }

  /**
   * Logs what the server holds and how hard it works, once a `loadLogMs` while it holds sockets or documents: the
   * figures docs/capacity.md sizes the host by. Counts only, never ids, names, or addresses.
   */
  private logLoad(): void {
    const now = performance.now();
    const cpu = process.cpuUsage(this.lastCpu);
    const elapsedMs = Math.max(1, now - this.lastLoadAt);
    this.lastCpu = process.cpuUsage();
    this.lastLoadAt = now;
    const peakSockets = this.peakSockets;
    this.peakSockets = this.sockets.size;
    const droppedSockets = this.droppedSockets;
    this.droppedSockets = 0;
    this.measureQueue();
    const peakQueuedBytes = this.peakQueued;
    this.peakQueued = this.queued;
    const shedSockets = this.shedSockets;
    this.shedSockets = 0;
    const delayMs = (ns: number) =>
      this.loopDelay.count ? Math.round(Math.max(0, ns / 1e6 - LOOP_DELAY_RESOLUTION_MS) * 10) / 10 : 0;
    const eventLoopDelayMs = {
      p50: delayMs(this.loopDelay.percentile(50)),
      p99: delayMs(this.loopDelay.percentile(99)),
      max: delayMs(this.loopDelay.max),
    };
    this.loopDelay.reset();
    const { documents, failedStores } = this.hocuspocus;
    if (peakSockets === 0 && documents.size === 0 && failedStores.size === 0) return;
    let connections = 0;
    for (const document of documents.values()) connections += document.getConnectionsCount();
    let busiestAddressSockets = 0;
    for (const open of this.perAddress.values()) busiestAddressSockets = Math.max(busiestAddressSockets, open);
    this.deps.log.info(
      {
        sockets: this.sockets.size,
        peakSockets,
        droppedSockets,
        shedSockets,
        busiestAddressSockets,
        sessions: this.sessions.size,
        documents: documents.size,
        connections,
        failedStores: failedStores.size,
        queuedBytes: this.queued,
        peakQueuedBytes,
        queueBudgetBytes: this.queueBudget,
        // Of one core: (user + system microseconds) / (elapsed milliseconds * 1000) * 100.
        cpuPercent: Math.round((cpu.user + cpu.system) / elapsedMs / 10),
        rssMb: Math.round(process.memoryUsage.rss() / (1024 * 1024)),
        eventLoopDelayMs,
      },
      "Realtime load",
    );
  }

  /**
   * Stores again every document whose last store failed. Hocuspocus retries only documents nobody has open; one that
   * devices keep open would otherwise wait for its next change, and a document nobody changes again after a
   * database outage would keep its last changes in memory only.
   */
  private retryStores(): void {
    this.hocuspocus.retryFailedStores();
    for (const [name, payload] of this.hocuspocus.failedStores) {
      const document = this.hocuspocus.documents.get(name);
      if (!document || this.hocuspocus.unloadingDocuments.has(name) || document.getConnectionsCount() === 0) continue;
      void this.hocuspocus.storeDocumentHooks(document, { ...payload, document }, true);
    }
  }

  // ------------------------------------------------------------------ sockets

  /** The HTTP server's `upgrade` listener. */
  readonly handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // Node removes its own error listener from upgraded sockets; an error without one would end the process.
    socket.on("error", () => socket.destroy());
    if (pathOf(request.url ?? "") !== COLLAB_PATH) {
      socket.destroy();
      return;
    }
    if (this.closing) return refuseUpgrade(socket, 503);
    if (request.headers.origin !== this.deps.config.appOrigin) return refuseUpgrade(socket, 403);
    // Counted like the REST budgets: IPv4 per address, IPv6 per /64.
    const address = addressKey(clientAddress(request, this.deps.config.trustProxy));
    const open = this.perAddress.get(address) ?? 0;
    if (open >= this.settings.maxSocketsPerAddress) return refuseUpgrade(socket, 429);
    this.perAddress.set(address, open + 1);
    socket.once("close", () => {
      const left = (this.perAddress.get(address) ?? 1) - 1;
      if (left > 0) this.perAddress.set(address, left);
      else this.perAddress.delete(address);
    });
    this.wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws, request, socket));
  };

  /** Takes a socket `ws` has upgraded; `raw` is the connection under it. */
  private accept(ws: WebSocket, request: IncomingMessage, raw: Duplex): void {
    const { socketMessages, socketBytes } = this.settings;
    const entry: SocketEntry = {
      ws,
      client: null,
      connections: new Set(),
      messages: new TokenBucket(socketMessages.rate, socketMessages.burst),
      bytes: new TokenBucket(socketBytes.rate, socketBytes.burst),
      closing: false,
      overflowed: false,
      kill: null,
      sessions: new Set(),
      liveness: new Liveness(this.settings, performance.now()),
      answerWaits: [],
      releasing: false,
      waitingDocs: new Map(),
      heldMessages: 0,
      heldBytes: 0,
    };
    this.sockets.add(entry);
    this.peakSockets = Math.max(this.peakSockets, this.sockets.size);
    // Hooks see the path and the checked origin; nothing else of the upgrade request is needed.
    const fetchRequest = new Request(new URL(request.url ?? COLLAB_PATH, this.deps.config.appOrigin), {
      headers: { origin: this.deps.config.appOrigin },
    });
    const context: RealtimeContext = { socket: entry };
    // Hocuspocus writes to the socket through this, so what waits to be sent stays bounded.
    const sink: WebSocketLike = {
      get readyState() {
        return ws.readyState;
      },
      send: (data) => this.send(entry, data),
      close: (code, reason) => ws.close(code, reason),
    };
    const client = this.hocuspocus.handleConnection(sink, fetchRequest, context);
    entry.client = client;
    ws.on("message", (data, isBinary) => this.receive(entry, data, isBinary));
    // Anything from the device shows it is still there: a pong, a message, or part of a large one.
    const heard = () => entry.liveness.heard(performance.now());
    raw.on("data", heard);
    ws.on("pong", (payload) => this.confirmed(entry, payload));
    ws.on("error", (err: Error & { code?: string }) =>
      this.deps.log.debug({ wsError: err.code ?? err.name }, "Realtime socket error"),
    );
    ws.once("close", (code, reason) => {
      raw.off("data", heard);
      this.sockets.delete(entry);
      if (entry.kill) clearTimeout(entry.kill);
      this.failAnswers(entry);
      this.leaveSessions(entry);
      try {
        client.handleClose({ code, reason: reason.toString() });
      } catch (err) {
        this.deps.log.warn({ err }, "Could not close a realtime socket's documents");
      }
    });
    if (this.closing) this.closeSocket(entry, SERVER_RESTARTING);
  }

  private receive(entry: SocketEntry, data: RawData, isBinary: boolean): void {
    if (entry.closing || !entry.client) return;
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!entry.messages.take() || !entry.bytes.take(buffer.byteLength)) {
      this.closeSocket(entry, REALTIME_CLOSE.tooManyMessages);
      return;
    }
    const message = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const envelope = isBinary ? readEnvelope(message) : null;
    if (!envelope || (!isSyncMessageType(envelope.type) && message.byteLength > MAX_OTHER_MESSAGE_BYTES)) {
      this.closeSocket(entry, INVALID_MESSAGE);
      return;
    }
    const held = entry.waitingDocs.size > 0 ? entry.waitingDocs.get(envelope.name) : undefined;
    if (held) {
      held.messages += 1;
      held.bytes += message.byteLength;
      entry.heldMessages += 1;
      entry.heldBytes += message.byteLength;
      if (entry.heldMessages > MAX_HELD_MESSAGES || entry.heldBytes > MAX_HELD_BYTES) {
        this.stoppedReading(entry);
        return;
      }
    }
    entry.client.handleMessage(message);
  }

  /**
   * Sends what Hocuspocus writes to a socket. A socket that already holds more than it may is not reading what it
   * receives: it gets nothing more, and closes as over budget. So does the socket, when what all sockets hold would
   * pass their budget, if it is one of those holding the most (makeQueueRoom).
   */
  private send(entry: SocketEntry, data: Parameters<WebSocketLike["send"]>[0]): void {
    if (entry.overflowed) return;
    const waiting = this.waiting(entry);
    if (waiting > this.settings.maxBufferedBytes) {
      entry.overflowed = true;
      this.deps.log.warn({ waiting }, "Closed a realtime socket that stopped reading");
      // Not from inside Hocuspocus' broadcast: closing tears down the socket's document connections.
      setImmediate(() => this.closeSocket(entry, REALTIME_CLOSE.tooManyMessages));
      return;
    }
    const bytes = byteLengthOf(data);
    if (this.queued + bytes > this.queueBudget && !this.makeQueueRoom(entry, bytes)) return;
    entry.ws.send(data);
    this.queued += bytes;
    if (this.queued > this.peakQueued) this.peakQueued = this.queued;
    entry.liveness.sent(bytes, performance.now());
    if (entry.liveness.unconfirmed() > this.settings.confirmMark) this.pingNow(entry);
  }

  /**
   * What waits to be sent to a socket: what the server wrote to it and its device has not confirmed. The operating
   * system takes megabytes for each socket before anything waits in the server, and that memory counts toward the
   * container's as well, so the server counts from what the device confirms: a pong shows that everything sent
   * before its ping has arrived (liveness.ts). Some of it may be on the network already.
   */
  private waiting(entry: SocketEntry): number {
    return Math.max(entry.ws.bufferedAmount, entry.liveness.unconfirmed());
  }

  /** Pings a socket now, unless it still owes the answer to an earlier ping. */
  private pingNow(entry: SocketEntry): void {
    if (entry.closing || entry.liveness.awaitsPong() || entry.ws.readyState !== entry.ws.OPEN) return;
    const verdict = entry.liveness.check(performance.now());
    if (verdict.kind !== "ping") return;
    try {
      entry.ws.ping(verdict.payload);
    } catch {
      // The socket is closing; its close event cleans up.
    }
  }

  /** A pong arrived: the device has taken what was sent before its ping, so answers that waited for that may go. */
  private confirmed(entry: SocketEntry, payload: Uint8Array): void {
    const now = performance.now();
    entry.liveness.pong(payload, now);
    if (entry.closing || entry.overflowed) return;
    if (entry.answerWaits.length > 0) this.releaseAnswers(entry, now);
    if (entry.liveness.unconfirmed() > this.settings.confirmMark) this.pingNow(entry);
  }

  /** Every queueCheckMs: measures what waits to be sent, and lets go the sync answers whose socket has taken enough. */
  private measureQueue(): void {
    const now = performance.now();
    let queued = 0;
    for (const entry of this.sockets) {
      if (entry.overflowed) continue;
      queued += this.waiting(entry);
      if (entry.answerWaits.length > 0) this.releaseAnswers(entry, now);
    }
    this.queued = queued;
    if (queued > this.peakQueued) this.peakQueued = queued;
  }

  /**
   * Makes room within the budget of what all sockets may have waiting to be sent, for `bytes` more to `entry`. When
   * what they hold is over it, cuts the sockets holding the most until it is under QUEUE_SHED_TO of it: a device
   * that stops reading what it receives holds more than any that reads, however slow its network. Sockets whose
   * device was asked to confirm and has not for confirmGraceMs go first, so a device that was sent a document a
   * moment ago does not go in place of one that stopped reading. Returns whether `entry` may still be sent to.
   */
  private makeQueueRoom(entry: SocketEntry, bytes: number): boolean {
    const now = performance.now();
    const { confirmMark, confirmGraceMs } = this.settings;
    const holding: Array<[SocketEntry, number, boolean]> = [];
    let queued = 0;
    for (const other of this.sockets) {
      if (other.overflowed) continue;
      const waiting = this.waiting(other);
      queued += waiting;
      if (waiting === 0) continue;
      const late = waiting > confirmMark && other.liveness.unconfirmedFor(now) > confirmGraceMs;
      holding.push([other, waiting, late]);
    }
    this.queued = queued;
    if (queued + bytes <= this.queueBudget) return true;
    holding.sort((a, b) => Number(b[2]) - Number(a[2]) || b[1] - a[1]);
    const target = this.queueBudget * QUEUE_SHED_TO;
    let sockets = 0;
    let freedBytes = 0;
    for (const [other, waiting] of holding) {
      if (queued + bytes <= target) break;
      this.shed(other);
      queued -= waiting;
      freedBytes += waiting;
      sockets += 1;
    }
    this.queued = queued;
    this.deps.log.warn(
      { sockets, freedBytes, queuedBytes: queued, budgetBytes: this.queueBudget },
      "Closed the realtime sockets with the most waiting to be sent",
    );
    return !entry.overflowed;
  }

  /**
   * Cuts a socket to free what waits to be sent to it now: a close frame would wait behind it. Its document
   * connections close with the socket, as over budget.
   */
  private shed(entry: SocketEntry): void {
    entry.overflowed = true;
    entry.closing = true;
    this.shedSockets += 1;
    this.failAnswers(entry);
    entry.ws.terminate();
  }

  /** Closes a socket whose device does not take what it is sent, while it keeps asking or sending. */
  private stoppedReading(entry: SocketEntry): void {
    this.deps.log.warn(
      { waiting: this.waiting(entry), heldMessages: entry.heldMessages },
      "Closed a realtime socket that stopped reading",
    );
    this.closeSocket(entry, REALTIME_CLOSE.tooManyMessages);
  }

  /**
   * Holds a sync answer while its socket has more than answerQueueMark waiting to be sent. Each answer encodes up to
   * a whole document, so a device that keeps asking and stops reading would otherwise have the server keep every
   * one. Answers go in the order they were asked for, each once the socket has taken enough of what was sent before
   * it (releaseAnswers).
   */
  private async answerTurn(connection: Connection, socket: SocketEntry): Promise<void> {
    if (socket.answerWaits.length === 0 && this.waiting(socket) <= this.settings.answerQueueMark) return;
    const name = connection.document.name;
    this.beginWait(socket, name);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.answerWaits.push({ resolve, reject, deadline: null });
        // The device's next pong lets the answer go.
        this.pingNow(socket);
      });
    } finally {
      this.endWait(socket, name);
    }
    if (socket.closing || !connection.document.hasConnection(connection)) throw { ...REALTIME_CLOSE.tooManyMessages };
  }

  /**
   * Lets the first waiting sync answer of a socket go once the socket holds no more than answerQueueMark. The answer
   * is sent within this turn of the event loop; the next one waits for it to be counted. An answer first in line
   * waits at most as long as what the socket holds takes at the slowest network speed devices are given
   * (slowNetworkBytesPerSecond), plus maxAnswerWaitMs; past that the socket closes.
   */
  private releaseAnswers(entry: SocketEntry, now: number): void {
    const first = entry.answerWaits[0];
    if (!first || entry.releasing || entry.closing) return;
    const waiting = this.waiting(entry);
    if (waiting <= this.settings.answerQueueMark) {
      entry.answerWaits.shift();
      first.resolve();
      entry.releasing = true;
      setImmediate(() => {
        entry.releasing = false;
        this.releaseAnswers(entry, performance.now());
      });
      return;
    }
    const { slowNetworkBytesPerSecond, maxAnswerWaitMs } = this.settings;
    first.deadline ??= now + (waiting / slowNetworkBytesPerSecond) * 1000 + maxAnswerWaitMs;
    if (now >= first.deadline) this.stoppedReading(entry);
  }

  /** Ends the sync answers that wait on a socket that closes: their connections close with it. */
  private failAnswers(entry: SocketEntry): void {
    for (const wait of entry.answerWaits.splice(0)) wait.reject({ ...REALTIME_CLOSE.tooManyMessages });
  }

  /** Notes that an answer for `name` waits: Hocuspocus holds what the device sends for it meanwhile. */
  private beginWait(socket: SocketEntry, name: string): void {
    const held = socket.waitingDocs.get(name);
    if (held) held.waits += 1;
    else socket.waitingDocs.set(name, { waits: 1, messages: 0, bytes: 0 });
  }

  private endWait(socket: SocketEntry, name: string): void {
    const held = socket.waitingDocs.get(name);
    if (!held) return;
    held.waits -= 1;
    if (held.waits > 0) return;
    socket.waitingDocs.delete(name);
    socket.heldMessages -= held.messages;
    socket.heldBytes -= held.bytes;
  }

  /**
   * Closes a socket: each document connection first (the provider reports its reason), then the socket with the
   * code and reason, cut after a grace period if the device does not answer.
   */
  private closeSocket(entry: SocketEntry, close: { code: number; reason: string }): void {
    if (entry.closing) return;
    entry.closing = true;
    this.failAnswers(entry);
    try {
      entry.client?.handleClose(close);
    } catch (err) {
      this.deps.log.warn({ err }, "Could not close a realtime socket's documents");
    }
    try {
      entry.ws.close(close.code, close.reason);
    } catch {
      entry.ws.terminate();
    }
    entry.kill = setTimeout(() => entry.ws.terminate(), this.settings.closeGraceMs);
    entry.kill.unref();
  }

  /** Closes every socket with a document connection whose viewer matches. */
  private closeSockets(match: (viewer: Viewer) => boolean, close: RealtimeClose): void {
    for (const entry of [...this.sockets]) {
      for (const connection of entry.connections) {
        const viewer = viewerOf(connection);
        if (viewer && match(viewer)) {
          this.closeSocket(entry, close);
          break;
        }
      }
    }
  }

  /**
   * Every `pingIntervalMs`: pings each socket that owes no answer, and cuts each whose device has not answered in time
   * (liveness.ts). A cut socket closes like any other: its document connections end, and Hocuspocus tells the
   * other devices that its awareness states are gone, so its presence leaves the room at once.
   */
  private checkSockets(): void {
    const now = performance.now();
    const overdue: SocketEntry[] = [];
    for (const entry of this.sockets) {
      if (entry.closing || entry.ws.readyState !== entry.ws.OPEN) continue;
      // Hocuspocus also ends a connection that sends nothing for its timeout; this check decides instead.
      entry.client?.touch();
      const verdict = entry.liveness.check(now);
      if (verdict.kind === "overdue") {
        overdue.push(entry);
        continue;
      }
      if (verdict.kind !== "ping") continue;
      try {
        entry.ws.ping(verdict.payload);
      } catch {
        // The socket is closing; its close event cleans up.
      }
    }
    if (overdue.length === 0) return;
    // A server busy for seconds has not read what devices sent meanwhile: decide once what has arrived is read.
    setImmediate(() => {
      const later = performance.now();
      for (const entry of overdue) if (!entry.closing && entry.liveness.overdue(later)) this.dropSocket(entry);
    });
  }

  /** Cuts a socket whose device stopped answering: nothing reaches the device, so there is no close handshake. */
  private dropSocket(entry: SocketEntry): void {
    entry.closing = true;
    this.droppedSockets += 1;
    this.deps.log.debug("Dropped a realtime socket whose device stopped answering");
    entry.ws.terminate();
  }

  // ------------------------------------------------------------------ Hocuspocus hooks

  private extension(): Extension<RealtimeContext> {
    return {
      onAuthenticate: (data) => this.onAuthenticate(data),
      connected: (data) => this.connected(data),
      onLoadDocument: (data) => this.onLoadDocument(data),
      onStoreDocument: (data) => this.onStoreDocument(data),
      beforeHandleMessage: (data) => this.beforeHandleMessage(data),
      afterHandleMessage: async (data: afterHandleMessagePayload<RealtimeContext>) => this.releaseLock(data.connection),
      beforeSync: (data) => this.beforeSync(data),
      beforeHandleAwareness: async (data) => this.beforeHandleAwareness(data),
      beforeUnloadDocument: async (data) => this.beforeUnloadDocument(data),
    };
  }

  private async onAuthenticate({
    token,
    documentName,
    connectionConfig,
    context,
  }: onAuthenticatePayload<RealtimeContext>): Promise<Partial<RealtimeContext>> {
    const ref = parseDocName(documentName);
    if (!ref) throw authFailure("no-access");
    let authenticated: { viewer: Viewer; seq: number };
    try {
      authenticated = await this.auth.authenticate(token, ref);
    } catch (err) {
      if (isAuthFailure(err)) throw err;
      this.deps.log.error({ err, doc: documentName }, "Could not authorize a realtime connection");
      throw authFailure("unavailable");
    }
    // The settle window starts only for a device that authenticated, so a refused token cannot hold back duplicate
    // cleanup or grow this map; the device sends nothing before this point, so the window still precedes its sync.
    this.lastAuthAt.set(ref.workshopId, Date.now());
    const { viewer, seq } = authenticated;
    await this.payForOpen(context.socket, viewer, documentName);
    connectionConfig.readOnly = viewer.access === "read";
    this.lastAuthAt.set(ref.workshopId, Date.now());
    return { viewer, authSeq: seq };
  }

  /** A document connection is set up: register it, and end it if its access changed while it was set up. */
  private async connected({ connection, context }: connectedPayload<RealtimeContext>): Promise<void> {
    // Hocuspocus does not undo a connection when this hook fails, so it never throws.
    try {
      const { viewer, socket } = context;
      if (!viewer) return;
      socket.connections.add(connection);
      connection.onClose(() => {
        socket.connections.delete(connection);
        this.releaseLock(connection);
      });
      this.stateOf(connection);
      this.joinSession(socket, viewer);
      if (this.overConnectionLimit(socket, connection.document.name)) {
        this.closeSocket(socket, REALTIME_CLOSE.tooManyMessages);
        return;
      }
      const revoked = this.auth.revocations.since(context.authSeq ?? 0, revocationKeys(viewer));
      if (revoked) this.endConnection(socket, connection, revoked);
    } catch (err) {
      this.deps.log.error({ err }, "Could not register a realtime connection");
    }
  }

  /**
   * Whether a socket holds more document connections than a device opens, in all or to one document. Each one
   * receives every change and awareness update of its document, so they must not multiply without bound.
   */
  private overConnectionLimit(socket: SocketEntry, documentName: string): boolean {
    if (socket.connections.size > this.settings.maxDocumentConnections) return true;
    let same = 0;
    for (const connection of socket.connections) if (connection.document.name === documentName) same += 1;
    return same > MAX_CONNECTIONS_PER_DOCUMENT;
  }

  private endConnection(socket: SocketEntry, connection: Connection, revocation: string): void {
    const kind = revocation.slice(0, 2);
    if (kind === "s:") this.closeSocket(socket, REALTIME_CLOSE.sessionEnded);
    else if (kind === "a:" || kind === "m:") this.closeSocket(socket, REALTIME_CLOSE.accessChanged);
    else connection.close(REALTIME_CLOSE.documentDeleted);
  }

  private async onLoadDocument({ document, documentName }: onLoadDocumentPayload<RealtimeContext>): Promise<void> {
    const ref = parseDocName(documentName);
    if (!ref) throw GONE();
    const seq = this.auth.revocations.current;
    try {
      const stored = await this.store.load(ref, documentName);
      if (!stored) throw GONE();
      let tracker = new CostTracker();
      if (stored.state) {
        // What loading the row costs is counted before Yjs integrates it; a row over budget stays unloaded.
        const counted = CostTracker.fromState(stored.state);
        if (!counted.tracker) {
          if (counted.cost === Infinity) throw new Error("The stored state does not decode");
          this.refusedLoad(documentName, stored.state.byteLength, counted.cost);
          throw authFailure("unavailable");
        }
        tracker = counted.tracker;
        Y.applyUpdate(document, stored.state, SEED_ORIGIN);
      }
      this.store.track(document, stored.version);
      this.trackCost(document, tracker, stored.state?.byteLength ?? 0);
      let changed = false;
      if (stored.state) {
        if (ref.kind === "tables" && tracker.total + SERVER_WRITE_RESERVE <= DOC_COST_BUDGET) {
          // The registry follows the database; a change made while the server was away arrives now. A registry
          // without room for it stays as it is, rather than go over its budget.
          const tables = await listTables(this.deps.db, ref.workshopId);
          changed = changedBy(document, () => writeTablesRegistry(document, tables, SEED_ORIGIN));
        }
      } else {
        await this.store.seed(ref, document, stored.workshop);
        changed = true;
      }
      if (changed && (await this.persist(ref, documentName, document)) === "gone") throw GONE();
    } catch (err) {
      if (isAuthFailure(err)) throw err;
      this.deps.log.error({ err, doc: documentName }, "Could not load a realtime document");
      throw authFailure("unavailable");
    }
    const gone = [`d:${ref.workshopId}`];
    if (ref.tableId !== undefined) gone.push(`t:${ref.workshopId}:${ref.tableId}`);
    if (this.auth.revocations.since(seq, gone)) throw GONE();
    this.watch(ref, document);
    this.counts.track(ref, documentName, document, () => this.costs.get(document)?.total ?? 0);
    this.capBroadcasts(document);
    this.loadedAt.set(document, Date.now());
  }

  /**
   * Sends a document's batched broadcast once it holds MAX_BATCHED_UPDATES updates. Hocuspocus queues each update
   * before this listener hears it; a count that also includes updates it already sent only sends a batch early.
   */
  private capBroadcasts(document: Document): void {
    let batched = 0;
    document.on("update", () => {
      batched += 1;
      if (batched < MAX_BATCHED_UPDATES) return;
      batched = 0;
      try {
        document.flush();
      } catch (err) {
        this.deps.log.error({ err, doc: document.name }, "Could not send a realtime broadcast");
      }
    });
  }

  /** Logs that a stored document is over its cost budget, once a minute per document: clients retry the load. */
  private refusedLoad(doc: string, bytes: number, cost: number): void {
    const now = Date.now();
    const last = this.refusedLoads.get(doc);
    if (last !== undefined && now - last < REFUSED_LOAD_LOG_MS) return;
    this.refusedLoads.set(doc, now);
    this.deps.log.error(
      { doc, bytes, cost: Math.round(cost), budget: DOC_COST_BUDGET },
      "Refused to load a realtime document over its cost budget",
    );
  }

  /**
   * Starts tracking a loaded document's cost, and timing the client updates applied to it. `bytes`: the size of
   * the document's encoded state now.
   */
  private trackCost(document: Document, tracker: CostTracker, bytes: number): DocumentCost {
    const cost = new DocumentCost(
      document,
      tracker,
      {
        applied: ({ connection, ms }) => this.applied(document.name, connection as Connection, ms),
        failed: (err) => this.deps.log.warn({ err, doc: document.name }, "Could not track a realtime document's cost"),
      },
      bytes,
    );
    this.costs.set(document, cost);
    return cost;
  }

  private costOf(document: Document): DocumentCost {
    const cost = this.costs.get(document);
    if (cost) return cost;
    const state = Y.encodeStateAsUpdate(document);
    const { tracker } = CostTracker.fromState(state, Infinity);
    return this.trackCost(document, tracker ?? new CostTracker(), state.byteLength);
  }

  /**
   * An accepted client update was applied. One that took long is logged without its content; one that took far too
   * long closes its socket, as over budget.
   */
  private applied(doc: string, connection: Connection, ms: number): void {
    const state = this.states.get(connection);
    const accepted = state?.accepted ?? null;
    if (state) state.accepted = null;
    if (ms <= this.settings.slowUpdateMs) return;
    this.deps.log.warn({ doc, ...accepted, ms: Math.round(ms) }, "Applied a slow realtime update");
    if (ms <= this.settings.maxUpdateMs) return;
    const socket = (connection.context as RealtimeContext).socket;
    // Not from inside the Yjs transaction: closing the socket may unload the document.
    setImmediate(() => this.closeSocket(socket, REALTIME_CLOSE.tooManyMessages));
  }

  /**
   * Watches a table or private document for notes the server has something to finish for: a note that was moved or
   * deleted, or that may now have a copy elsewhere (dedupe.ts).
   */
  private watch(ref: DocRef, document: Y.Doc): void {
    if ((ref.kind !== "table" && ref.kind !== "private") || ref.tableId === undefined) return;
    const home: EntryHome = { tableId: ref.tableId, confidential: ref.kind === "private" };
    const entries = document.getMap(MAP.entries);
    const idsOf = (keys: Iterable<string>): Set<string> => {
      const ids = new Set<string>();
      for (const key of keys) {
        // A note that is there, or a marker about one: a move, a delete, or a late field.
        const id = entries.has(key) ? entryIdOfKey(key) : null;
        if (id !== null) ids.add(id);
      }
      return ids;
    };
    entries.observe((event, transaction) => {
      try {
        if (isDedupeOrigin(transaction.origin)) return;
        const ids = idsOf(event.keysChanged);
        if (ids.size) this.cleaner.note(ref.workshopId, ids);
      } catch (err) {
        this.deps.log.error({ err }, "Could not watch a document for moved notes");
      }
    });
    // The server holds every edit it confirmed. When a device takes a copy of a note away that held one the device
    // never saw (it moved the note back into this document while it was offline), the server says so itself, beside
    // the copy's tombstone: the person who made the edit may never come back to say it. "afterTransaction" comes
    // before Yjs drops what the deleted copy held.
    document.on("afterTransaction", (transaction: Y.Transaction) => {
      try {
        if (isDedupeOrigin(transaction.origin) || transaction.origin === SEED_ORIGIN) return;
        for (const orphan of orphanedEdits(document, transaction, home, { carried: true })) {
          if (orphan.kind === "late") writeLateFields(document, orphan.id, orphan.item, orphan.fields, LATE_ORIGIN);
        }
      } catch (err) {
        this.deps.log.error({ err }, "Could not keep the edits of a moved note");
      }
    });
    this.cleaner.loaded(ref.workshopId, docName(ref));
    // After a restart, whatever was left half done is found again as its documents load.
    const ids = idsOf(entries.keys());
    if (ids.size) this.cleaner.note(ref.workshopId, ids);
  }

  private async onStoreDocument({ document, documentName }: onStoreDocumentPayload<RealtimeContext>): Promise<void> {
    const ref = parseDocName(documentName);
    if (!ref) return;
    try {
      // "gone": the workshop or table was deleted; there is nothing to keep.
      await this.persist(ref, documentName, document);
      this.storeFailures.delete(documentName);
    } catch (err) {
      // A failing document is stored again after each change, every retryStoresMs, and every second of a shutdown:
      // its first failure is logged, then one a minute with the count, so an outage does not flood the log.
      const now = Date.now();
      const failure = this.storeFailures.get(documentName) ?? { count: 0, loggedAt: -Infinity };
      failure.count += 1;
      if (now - failure.loggedAt >= STORE_FAILURE_LOG_MS) {
        failure.loggedAt = now;
        this.deps.log.error({ err, doc: documentName, failures: failure.count }, "Could not store a realtime document");
      }
      this.storeFailures.set(documentName, failure);
      throw STORE_FAILED;
    }
  }

  /**
   * Stores a loaded document. What another process stored since this one last read or wrote the row is applied to
   * the document first, and counted like any other change; a merge that takes the document over its cost budget is
   * logged, because the document would then be refused at its next load.
   */
  private persist(ref: DocRef, name: string, document: Document): Promise<PersistResult> {
    return this.store.persist(
      ref,
      name,
      document,
      (stored) => {
        Y.applyUpdate(document, stored, MERGE_ORIGIN);
        const cost = this.costOf(document);
        if (cost.total <= DOC_COST_BUDGET) return;
        cost.rebase();
        if (cost.total > DOC_COST_BUDGET) {
          this.deps.log.warn(
            { doc: name, cost: Math.round(cost.total), budget: DOC_COST_BUDGET },
            "Merged a realtime document over its cost budget",
          );
        }
      },
      // What answering a sync step 1 costs follows the size of the document's state.
      (bytes) => this.costs.get(document)?.encoded(bytes),
      // What the row keeps of it: the counts as they stand, or, before it is counted, its notes and tracked cost.
      () => {
        const counted = this.counts.totals(ref, name);
        if (counted) return counted;
        return { ...docNotes(ref, document), cost: this.costOf(document).total };
      },
    );
  }

  /**
   * Keeps a document loaded while its last store failed, so the retry still has what nobody stored. Hocuspocus
   * unloads a document when its last connection closes or a server write ends, whether or not its store failed.
   * A document that loaded only a moment ago stays loaded too, for KEEP_LOADED_MS_PER_UNIT of its cost, and is
   * unloaded then unless a device opened it meanwhile; that device's leaving unloads it.
   */
  private async beforeUnloadDocument({ documentName, document }: beforeUnloadDocumentPayload): Promise<void> {
    if (this.hocuspocus.failedStores.has(documentName)) throw KEEP_LOADED;
    const loadedAt = this.loadedAt.get(document);
    const cost = this.costs.get(document);
    if (this.closing || loadedAt === undefined || !cost) return;
    const wait = loadedAt + cost.total * KEEP_LOADED_MS_PER_UNIT - Date.now();
    if (wait <= 0) return;
    if (!this.unloadTimers.has(document)) {
      const timer = setTimeout(() => {
        this.unloadTimers.delete(document);
        void this.hocuspocus.unloadDocument(document);
      }, Math.ceil(wait));
      timer.unref();
      this.unloadTimers.set(document, timer);
    }
    throw KEEP_LOADED;
  }

  /**
   * Has the session pay for each message of its document connections, whatever the message holds, from its cost
   * budget over all its sockets: the per-socket message budgets alone would let one session multiply them by
   * opening sockets. Then takes the document's lock for a sync message from a connection that may write, so the
   * update is checked and applied while nothing else changes the document. afterHandleMessage releases it, however
   * the message ends.
   */
  private async beforeHandleMessage({
    connection,
    update,
    documentName,
    context,
  }: beforeHandleMessagePayload<RealtimeContext>): Promise<void> {
    // A message that waited while its socket closed, which closed its connections: Hocuspocus still hands it over.
    // Nothing of it is needed: the device sends what the server lacks again when it reconnects.
    if (context.socket.closing || !this.sockets.has(context.socket)) throw { ...REALTIME_CLOSE.tooManyMessages };
    const viewer = context.viewer;
    if (viewer && !this.joinSession(context.socket, viewer).cost.take(COST_WEIGHTS.message)) {
      throw this.overSessionBudget(context.socket, documentName, COST_WEIGHTS.message);
    }
    if (connection.readOnly) return;
    const envelope = readEnvelope(update);
    if (!envelope || !isSyncMessageType(envelope.type)) return;
    const release = await this.docLocks.acquire(documentName);
    const state = this.stateOf(connection);
    state.release?.();
    state.release = release;
  }

  private releaseLock(connection: Connection): void {
    const state = this.states.get(connection);
    if (!state) return;
    // The update is applied, or was refused: the document's count holds it now, or never will.
    const held = state.held;
    state.held = null;
    held?.();
    const release = state.release;
    if (!release) return;
    state.release = null;
    release();
  }

  private stateOf(connection: Connection): ConnectionState {
    let state = this.states.get(connection);
    if (!state) {
      const { syncMessages, step1Messages } = this.settings;
      state = {
        budget: new TokenBucket(syncMessages.rate, syncMessages.burst),
        step1: new TokenBucket(step1Messages.rate, step1Messages.burst),
        accepted: null,
        synced: false,
        release: null,
        held: null,
      };
      this.states.set(connection, state);
    }
    return state;
  }

  /**
   * Checks each update before Hocuspocus applies it, and what integrating it will cost. A refused update closes
   * that document connection and leaves the document as it was. A device that sends updates too fast, or more
   * costly updates than its session may, loses its socket. The session pays for refused updates too: what checking
   * them cost, and for one refused as too costly, counting up to the update budget. It pays for the sync answers
   * it asks for from a budget of their own.
   */
  private async beforeSync({ connection, document, type, payload, context }: beforeSyncPayload<RealtimeContext>) {
    const viewer = context.viewer;
    if (!viewer) throw { ...REALTIME_CLOSE.updateRefused };
    // A message that waited while its socket closed, which closed its connections: Hocuspocus still hands it over.
    // Nothing of it is needed: the device sends what the server lacks again when it reconnects.
    if (context.socket.closing || !this.sockets.has(context.socket)) throw { ...REALTIME_CLOSE.tooManyMessages };
    const state = this.stateOf(connection);
    // A sync step 1 (type 0) makes the server encode what the device lacks of the whole document.
    if (!state.budget.take() || (type === 0 && !state.step1.take())) {
      this.closeSocket(context.socket, REALTIME_CLOSE.tooManyMessages);
      throw { ...REALTIME_CLOSE.tooManyMessages };
    }
    if (type === 0) {
      // A state vector holds a clock for each client the device knows of: far less than the largest update.
      if (payload.byteLength > MAX_UPDATE_BYTES) {
        this.deps.log.warn({ doc: document.name, bytes: payload.byteLength }, "Refused a realtime sync step 1");
        throw { ...REALTIME_CLOSE.updateRefused };
      }
      await this.payForAnswer(connection, viewer, context.socket, this.costOf(document).answerCost(payload));
      await this.answerTurn(connection, context.socket);
      return;
    }
    if (type !== 1 && type !== 2) return;
    // A read-only device's messages are never applied: Hocuspocus drops its updates, and compares its sync step 2
    // with the document. That step 2 holds what the device has that the server lacks, which it may not write, and
    // its delete set, far smaller than the largest update; comparing one sorts its deletion ranges.
    const maxBytes = type === 1 && !connection.readOnly ? MAX_STEP2_BYTES : MAX_UPDATE_BYTES;
    if (payload.byteLength <= maxBytes && connection.readOnly) {
      if (type === 2) return;
      await this.payForAnswer(connection, viewer, context.socket, this.costOf(document).readOnlyCost(payload));
      return;
    }
    // The workshop's bounds need its documents counted, once, before its first update.
    const counting = this.counts.pending(viewer.ref.workshopId);
    if (counting) {
      await counting;
      // The connection closed meanwhile, which let go of the document's lock: the device sends the update again
      // when it reconnects.
      if (state.release === null) throw { ...REALTIME_CLOSE.tooManyMessages };
    }
    const session = this.joinSession(context.socket, viewer);
    const inspected = inspectUpdate(payload, viewer.ref.kind, document, maxBytes);
    let problem: UpdateProblem | Bound | null = inspected.problem;
    let charge = inspected.work;
    if (inspected.problem === null) {
      const cost = this.costOf(document);
      const pending = cost.account(inspected.input, DOC_COST_BUDGET, UPDATE_COST_BUDGET);
      // Room in the workshop's bounds for what it adds, held until it is applied (releaseLock).
      const held = pending ? this.holdRoom(viewer.ref, document, inspected.writes, pending.added) : null;
      if (pending && held?.refused) {
        pending.rollback();
        problem = held.refused;
      } else if (pending && held) {
        // What applying it costs the server besides Yjs' work, when it changes the document: one that changes
        // nothing, such as the sync step 2 of a device that missed nothing, only gets its acknowledgement.
        const changes = inspected.input.structs.length > 0 || inspected.input.deleted > 0;
        const charged = pending.estimate + (changes ? COST_WEIGHTS.applied : 0);
        if (!session.cost.take(charged)) {
          pending.rollback();
          held.release!();
          throw this.overSessionBudget(context.socket, document.name, charged);
        }
        pending.commit();
        cost.expect(connection);
        state.accepted = {
          bytes: payload.byteLength,
          structs: inspected.input.structs.length,
          estimate: Math.round(pending.estimate),
        };
        state.held = held.release!;
        if (type === 1) state.synced = true;
        return;
      } else {
        problem = "cost";
        charge += UPDATE_COST_BUDGET;
      }
    }
    if (!session.cost.take(charge)) throw this.overSessionBudget(context.socket, document.name, charge);
    if (problem === "unresolved" && type === 2 && !state.synced) {
      // The provider can send an update it queued while away before its sync step 2, which brings what the update
      // depends on. Dropping it loses nothing: step 2 carries the same change.
      payload.fill(0);
      return;
    }
    this.deps.log.warn({ doc: document.name, problem, bytes: payload.byteLength }, "Refused a realtime update");
    throw { ...REALTIME_CLOSE.updateRefused };
  }

  /**
   * Holds room in the workshop's bounds for what an update adds: its cost, and to a table or private document, its
   * notes and their bytes. Past a bound it is refused like any other update; the device keeps the change.
   */
  private holdRoom(ref: DocRef, document: Document, writes: readonly EntryWrite[], cost: number): Hold {
    const notes =
      writes.length && (ref.kind === "table" || ref.kind === "private")
        ? noteGrowth(document, { tableId: ref.tableId!, confidential: ref.kind === "private" }, writes)
        : { notes: 0, bytes: 0 };
    if (notes.notes <= 0 && notes.bytes <= 0 && cost <= 0) return NOTHING_HELD;
    return this.counts.tryHold(ref.workshopId, new Map<string, Totals>([[document.name, { ...notes, cost }]]));
  }

  /** Closes the socket of a session over its cost budget; returns the close to throw to Hocuspocus. */
  private overSessionBudget(socket: SocketEntry, doc: string, estimate: number): RealtimeClose {
    this.deps.log.warn(
      { doc, estimate: Math.round(estimate) },
      "Closed a realtime socket over its session's update cost budget",
    );
    this.closeSocket(socket, REALTIME_CLOSE.tooManyMessages);
    return { ...REALTIME_CLOSE.tooManyMessages };
  }

  /**
   * Has the session pay for work done for a device that changes nothing: answering its sync step 1, or comparing a
   * read-only device's sync step 2 with the document. Past the session's burst the work waits its turn, without
   * the document lock, so the document's writers go on meanwhile. A socket whose answers would wait longer than
   * maxAnswerWaitMs closes; so does the connection, when its socket or itself closed during the wait.
   */
  private async payForAnswer(connection: Connection, viewer: Viewer, socket: SocketEntry, cost: number): Promise<void> {
    // Nothing is applied: the message needs no lock, and must not hold one while it waits.
    this.releaseLock(connection);
    const session = this.joinSession(socket, viewer);
    const wait = session.answers.reserve(cost, this.settings.maxAnswerWaitMs);
    if (wait === null) {
      this.deps.log.warn(
        { doc: connection.document.name, estimate: Math.round(cost) },
        "Closed a realtime socket over its session's sync answer budget",
      );
      this.closeSocket(socket, REALTIME_CLOSE.tooManyMessages);
      throw { ...REALTIME_CLOSE.tooManyMessages };
    }
    if (wait <= 0) return;
    const name = connection.document.name;
    this.beginWait(socket, name);
    try {
      await delay(Math.ceil(wait), undefined, { ref: false });
    } finally {
      this.endWait(socket, name);
    }
    if (socket.closing || !connection.document.hasConnection(connection)) throw { ...REALTIME_CLOSE.tooManyMessages };
  }

  /**
   * Has the session pay for a document connection before it opens, from the same budget as its sync answers:
   * opening one makes Hocuspocus send the device every awareness state of the document, and a device can close a
   * connection and open it again, or open one on each of many sockets. Past the budget the device is told to try
   * again later, which it does, backing off.
   */
  private async payForOpen(socket: SocketEntry, viewer: Viewer, documentName: string): Promise<void> {
    const states = this.hocuspocus.documents.get(documentName)?.awareness.getStates().size ?? 0;
    const cost = COST_WEIGHTS.open + states * COST_WEIGHTS.awarenessState;
    const session = this.joinSession(socket, viewer);
    const wait = session.answers.reserve(cost, this.settings.maxAnswerWaitMs);
    if (wait === null) {
      const now = Date.now();
      if (now - session.refusedOpenAt >= 60_000) {
        session.refusedOpenAt = now;
        this.deps.log.warn(
          { doc: documentName, estimate: cost },
          "Refused a realtime document over its session's sync answer budget",
        );
      }
      throw authFailure("unavailable");
    }
    if (wait > 0) await delay(Math.ceil(wait), undefined, { ref: false });
    if (socket.closing || !this.sockets.has(socket)) throw authFailure("unavailable");
  }

  // ------------------------------------------------------------------ sessions

  /**
   * The session of a document connection: its cost budgets, over all its sockets, and one timer that closes them
   * when the session expires.
   */
  private joinSession(socket: SocketEntry, viewer: Viewer): SessionEntry {
    let session = this.sessions.get(viewer.sessionHandle);
    if (!session) {
      const { sessionCost, answerCost } = this.settings;
      session = {
        handle: viewer.sessionHandle,
        sockets: new Set(),
        cost: new TokenBucket(sessionCost.rate, sessionCost.burst),
        answers: new TokenBucket(answerCost.rate, answerCost.burst),
        refusedOpenAt: 0,
        expiresAt: viewer.expiresAt,
        timer: null,
      };
      this.sessions.set(viewer.sessionHandle, session);
    }
    // Never a socket that closed: nothing would take it out of the session again.
    if (!session.sockets.has(socket) && !socket.closing && this.sockets.has(socket)) {
      session.sockets.add(socket);
      socket.sessions.add(session.handle);
      if (!session.timer) this.scheduleExpiry(session);
    }
    return session;
  }

  /** A socket closed. A session left without sockets keeps its cost budgets until they have refilled. */
  private leaveSessions(socket: SocketEntry): void {
    for (const handle of socket.sessions) {
      const session = this.sessions.get(handle);
      if (!session) continue;
      session.sockets.delete(socket);
      if (!session.sockets.size && session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
    }
    socket.sessions.clear();
  }

  private pruneSessions(): void {
    for (const [handle, session] of this.sessions) {
      if (!session.sockets.size && session.cost.full && session.answers.full) this.sessions.delete(handle);
    }
    const now = Date.now();
    for (const [doc, at] of this.refusedLoads) {
      if (now - at >= REFUSED_LOAD_LOG_MS) this.refusedLoads.delete(doc);
    }
    for (const doc of this.storeFailures.keys()) {
      if (!this.hocuspocus.documents.has(doc)) this.storeFailures.delete(doc);
    }
  }

  private scheduleExpiry(session: SessionEntry, delayMs = session.expiresAt - Date.now()): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => void this.expire(session), Math.min(Math.max(delayMs, 0), MAX_TIMER_MS));
    session.timer.unref();
  }

  /**
   * A session's expiry has come: its connections close with `session-ended`, unless it was extended meanwhile (a
   * staff session is, while its person uses the app). The database decides.
   */
  private async expire(session: SessionEntry): Promise<void> {
    session.timer = null;
    if (this.closing || !session.sockets.size) return;
    let expiresAt: number | null;
    try {
      expiresAt = await this.auth.sessionExpiry(session.handle);
    } catch (err) {
      this.deps.log.warn({ err: isAuthFailure(err) ? undefined : err }, "Could not check a realtime session's expiry");
      if (session.sockets.size && !session.timer) this.scheduleExpiry(session, EXPIRY_RETRY_MS);
      return;
    }
    if (this.closing || !session.sockets.size || session.timer) return;
    if (expiresAt !== null && expiresAt > Date.now()) {
      session.expiresAt = expiresAt;
      this.scheduleExpiry(session);
      return;
    }
    await this.bridge.onSessionsEnded([session.handle]);
  }

  /**
   * Awareness states carry the server's view of who the device is, and only the fields other devices use. A
   * connection speaks for its own client ids only.
   */
  private beforeHandleAwareness({
    document,
    connection,
    context,
    states,
    removedClients,
  }: beforeHandleAwarenessPayload<RealtimeContext>): void {
    const viewer = context?.viewer;
    if (!connection || !viewer) return;
    const own = document.getClients(connection);
    const user = { id: viewer.presenceId, name: viewer.displayName, role: viewer.role, tableId: viewer.tableId };
    let added = 0;
    // The ids the server and the other connections speak for, gathered once, and only while this connection may
    // still take another id: a scan of every connection per listed id would make one message cost the server
    // the number of ids times the number of connections.
    let taken: Set<number> | null = null;
    for (const [clientId, state] of [...states]) {
      if (!own.has(clientId)) {
        if (own.size + added >= MAX_AWARENESS_CLIENTS || (taken ??= takenClients(document, connection)).has(clientId)) {
          states.delete(clientId);
          continue;
        }
        added += 1;
      }
      states.set(clientId, sanitizeAwarenessState(state, user) as unknown as Record<string, unknown>);
    }
    for (const clientId of [...removedClients]) if (!own.has(clientId)) removedClients.delete(clientId);
  }

  /** Whether a device of the workshop is still sending what it changed while away. */
  private settling(workshopId: string): boolean {
    const lastAuth = this.lastAuthAt.get(workshopId);
    if (lastAuth !== undefined && Date.now() - lastAuth < this.settings.authSettleMs) return true;
    for (const entry of this.sockets) {
      for (const connection of entry.connections) {
        if (connection.readOnly || viewerOf(connection)?.workshopId !== workshopId) continue;
        if (!this.stateOf(connection).synced) return true;
      }
    }
    return false;
  }

  private pruneAuthTimes(): void {
    const now = Date.now();
    for (const [workshopId, at] of this.lastAuthAt) {
      if (now - at >= this.settings.authSettleMs) this.lastAuthAt.delete(workshopId);
    }
  }

  // ------------------------------------------------------------------ documents for the REST API

  /** The loaded document, waiting for one that is loading; null when it is not loaded or fails to load. */
  private async liveDoc(name: string): Promise<Document | null> {
    const loading = this.hocuspocus.loadingDocuments.get(name);
    if (loading) return loading.catch(() => null);
    return this.hocuspocus.documents.get(name) ?? null;
  }

  private async read<T>(refs: readonly DocRef[], fn: (docs: ReadonlyMap<string, Y.Doc>) => T): Promise<T> {
    const docs = new Map<string, Y.Doc>();
    const scratch: Y.Doc[] = [];
    try {
      for (const ref of refs) {
        const name = docName(ref);
        let doc: Y.Doc | null = await this.liveDoc(name);
        if (!doc) {
          doc = await storedDoc(this.store, ref, name);
          if (doc) scratch.push(doc);
        }
        if (doc) docs.set(name, doc);
      }
      return fn(docs);
    } finally {
      for (const doc of scratch) doc.destroy();
    }
  }

  /**
   * Changes a document through Hocuspocus, so connected devices see the change at once, and stores it before
   * resolving: a direct connection's own store would be lost if it failed while nobody else held the document.
   */
  private async write(ref: DocRef, fn: (doc: Y.Doc) => void, options: WriteOptions = {}): Promise<boolean> {
    const name = docName(ref);
    let connection;
    try {
      connection = await this.hocuspocus.openDirectConnection(name, { ...options.context, server: true });
    } catch (err) {
      if (isAuthFailure(err) && err.reason === "no-access") return false;
      // A document over its cost budget is refused at load: say so, rather than fail.
      const stored = await this.store.load(ref, name).catch(() => null);
      if (stored?.state) loadableState(stored.state, name);
      throw new Error("The document could not be opened", { cause: err });
    }
    // A write that needs room in its document needs it under its workshop's bounds too, unless the caller holds it.
    let room: Hold = NOTHING_HELD;
    try {
      if (options.needs && !options.held) {
        room = await this.counts.hold(
          ref.workshopId,
          new Map([[name, { notes: 0, bytes: 0, cost: options.needs }]]),
          options.leave,
        );
        if (room.refused) throw new WorkshopFull(name);
      }
      const document = connection.document!;
      let changed = false;
      const mark = () => {
        changed = true;
      };
      const release = await this.docLocks.acquire(name);
      try {
        this.makeRoom(name, document, options.needs ?? 0);
      } catch (err) {
        release();
        throw err;
      }
      document.on("update", mark);
      try {
        // The transaction runs synchronously; awaiting it surfaces an error thrown by `fn`.
        await connection.transact((doc) => fn(doc));
      } finally {
        document.off("update", mark);
        release();
      }
      if (!changed) return true;
      const result = await document.saveMutex.runExclusive(() => this.persist(ref, name, document));
      return result === "stored";
    } finally {
      room.release?.();
      await connection.disconnect().catch((err: unknown) => {
        this.deps.log.error({ err, doc: name }, "Could not release a realtime document");
      });
    }
  }

  /** Stores a loaded document as it is now; true when it is stored, or was not loaded. */
  private async storeNow(ref: DocRef): Promise<boolean> {
    const name = docName(ref);
    const document = await this.liveDoc(name);
    if (!document) return true;
    const result = await document.saveMutex.runExclusive(() => this.persist(ref, name, document));
    return result === "stored";
  }

  /** Throws DocumentFull unless the document has `needs` of its cost budget left. */
  private makeRoom(name: string, document: Document, needs: number): void {
    if (needs <= 0) return;
    const cost = this.costOf(document);
    if (cost.total + needs <= DOC_COST_BUDGET) return;
    cost.recount();
    if (cost.total + needs > DOC_COST_BUDGET) throw new DocumentFull(name, cost.total);
  }

  private async encodedStates(refs: readonly DocRef[]): Promise<Map<string, Uint8Array | null>> {
    const states = new Map<string, Uint8Array | null>();
    for (const ref of refs) {
      const name = docName(ref);
      const live = await this.liveDoc(name);
      states.set(name, live ? Y.encodeStateAsUpdate(live) : ((await this.store.load(ref, name))?.state ?? null));
    }
    return states;
  }

  private async ensure(ref: DocRef): Promise<void> {
    const name = docName(ref);
    if (this.hocuspocus.documents.has(name) || this.hocuspocus.loadingDocuments.has(name)) return;
    await this.store.ensure(ref, name);
  }

  /** Remembers a write until it settles, so shutdown can wait for it. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.writes.add(work);
    const done = () => this.writes.delete(work);
    work.then(done, done);
    return work;
  }

  /**
   * The notes a table that is being removed holds that were moved there from another table: read from its loaded
   * documents, which hold the latest, else from the rows that were deleted with it.
   */
  private movedIntoTable(
    workshopId: string,
    tableId: string,
    stored: ReadonlyMap<string, Uint8Array> | undefined,
  ): MovedIn[] {
    const moved: MovedIn[] = [];
    for (const ref of tableDocRefs(workshopId, tableId)) {
      if (ref.kind !== "table" && ref.kind !== "private") continue;
      const name = docName(ref);
      const live = this.hocuspocus.documents.get(name);
      if (live) {
        moved.push(...movedInto(live, tableId));
        continue;
      }
      const state = stored?.get(name);
      if (!state) continue;
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, loadableState(state, name));
        moved.push(...movedInto(doc, tableId));
      } catch (err) {
        // A row that cannot be read (over its cost budget): its notes went with the table all the same.
        this.deps.log.warn({ err, doc: name }, "Could not read the notes moved to a removed table");
      } finally {
        doc.destroy();
      }
    }
    return moved;
  }

  /**
   * Unloads a document without storing it and closes its connections: its table or workshop was deleted, and its
   * rows with it.
   */
  private async dropDocument(name: string): Promise<void> {
    const loading = this.hocuspocus.loadingDocuments.get(name);
    if (loading) await loading.catch(() => undefined);
    this.cleaner.forgetDocument(name);
    const document = this.hocuspocus.documents.get(name);
    if (!document) return;
    this.hocuspocus.debouncer.cancel(`onStoreDocument-${name}`);
    this.hocuspocus.documents.delete(name);
    this.hocuspocus.failedStores.delete(name);
    this.storeFailures.delete(name);
    for (const connection of document.getConnections()) connection.close(REALTIME_CLOSE.documentDeleted);
    document.destroy();
  }

  // ------------------------------------------------------------------ bridge

  private createBridge(): RealtimeBridge {
    return {
      onWorkshopCreated: async (workshop, tables) => {
        const refs: DocRef[] = [
          { kind: "meta", workshopId: workshop.id },
          { kind: "tables", workshopId: workshop.id },
          ...tables.map((t): DocRef => ({ kind: "table", workshopId: workshop.id, tableId: t.id })),
        ];
        for (const ref of refs) await this.documents.ensure(ref);
      },
      onTablesChanged: (workshopId) =>
        this.registryLocks.run(workshopId, async () => {
          this.auth.forgetWorkshop(workshopId);
          const tables = await listTables(this.deps.db, workshopId);
          await this.documents.write({ kind: "tables", workshopId }, (doc) => writeTablesRegistry(doc, tables), {
            needs: SERVER_WRITE_RESERVE,
          });
        }),
      onTableDeleted: async (workshopId, tableId, stored) => {
        this.auth.revocations.add(`t:${workshopId}:${tableId}`);
        this.auth.forgetWorkshop(workshopId);
        const moved = this.movedIntoTable(workshopId, tableId, stored);
        for (const ref of tableDocRefs(workshopId, tableId)) await this.dropDocument(docName(ref));
        this.counts.forgetTable(workshopId, tableId);
        await this.track(this.cleaner.tableRemoved(workshopId, moved));
      },
      onWorkshopDeleted: async (workshopId) => {
        this.auth.revocations.add(`d:${workshopId}`);
        this.auth.forgetWorkshop(workshopId);
        this.cleaner.forgetWorkshop(workshopId);
        const prefix = `ws:${workshopId}:`;
        const names = new Set(
          [...this.hocuspocus.documents.keys(), ...this.hocuspocus.loadingDocuments.keys()].filter((name) =>
            name.startsWith(prefix),
          ),
        );
        for (const name of names) await this.dropDocument(name);
        this.counts.forgetWorkshop(workshopId);
      },
      onWorkshopStatusChanged: async (workshopId) => {
        this.auth.revocations.add(`a:${workshopId}`);
        this.auth.forgetWorkshop(workshopId);
        this.closeSockets((viewer) => viewer.workshopId === workshopId, REALTIME_CLOSE.accessChanged);
      },
      onMemberAccessChanged: async (workshopId, userId) => {
        this.auth.revocations.add(`m:${workshopId}:${userId}`);
        this.auth.forgetWorkshop(workshopId);
        this.closeSockets(
          (viewer) => viewer.workshopId === workshopId && viewer.staffUserId === userId,
          REALTIME_CLOSE.accessChanged,
        );
      },
      onSessionsEnded: async (handles) => {
        const ended = new Set(handles);
        for (const handle of ended) {
          this.auth.revocations.add(`s:${handle}`);
          this.auth.forgetSession(handle);
        }
        this.closeSockets((viewer) => ended.has(viewer.sessionHandle), REALTIME_CLOSE.sessionEnded);
      },
      presence: (workshopId) => this.presence(workshopId),
      close: () => this.close(),
    };
  }

  /**
   * A guest changed their name or the table they follow: later awareness updates carry the new values, and the
   * cached session is read again.
   */
  sessionChanged(handle: string, change: { displayName: string; tableId: string | null }): void {
    this.auth.forgetSession(handle);
    for (const entry of this.sockets) {
      for (const connection of entry.connections) {
        const viewer = viewerOf(connection);
        if (viewer?.sessionHandle !== handle) continue;
        viewer.displayName = change.displayName;
        if (viewer.role === "participant") viewer.tableId = change.tableId;
      }
    }
  }

  /**
   * Distinct sessions with an open document connection to the workshop, by role, and by table: scribes count at
   * their tables, participants at the table they follow now, facilitators at none.
   */
  private async presence(workshopId: string): Promise<PresenceSnapshot> {
    const sessions = new Map<string, { role: Role; tables: string[] }>();
    for (const entry of this.sockets) {
      if (entry.closing) continue;
      for (const connection of entry.connections) {
        const viewer = viewerOf(connection);
        if (!viewer || viewer.workshopId !== workshopId || sessions.has(viewer.sessionHandle)) continue;
        sessions.set(viewer.sessionHandle, { role: viewer.role, tables: [...viewer.scribeTables] });
      }
    }
    const participants = [...sessions].filter(([, s]) => s.role === "participant").map(([handle]) => handle);
    const hashes = participants.map(idHashFromHandle).filter((hash): hash is Buffer => hash !== null);
    if (hashes.length) {
      const { rows } = await this.deps.db.query<{ id_hash: Buffer; table_id: string | null }>(
        "SELECT id_hash, table_id FROM sessions WHERE id_hash = ANY($1::bytea[]) AND workshop_id = $2",
        [hashes, workshopId],
      );
      for (const row of rows) {
        const session = sessions.get(sessionHandle(row.id_hash));
        if (session && row.table_id) session.tables = [row.table_id];
      }
    }
    const snapshot = emptyPresence();
    for (const session of sessions.values()) countConnection(snapshot, session.role, session.tables);
    return snapshot;
  }

  // ------------------------------------------------------------------ shutdown

  /** Whether a store or server write is pending or running. */
  private storing(): boolean {
    if (this.writes.size || this.docLocks.anyBusy) return true;
    for (const document of this.hocuspocus.documents.values()) {
      const id = `onStoreDocument-${document.name}`;
      if (
        this.hocuspocus.debouncer.isDebounced(id) ||
        this.hocuspocus.debouncer.isCurrentlyExecuting(id) ||
        document.saveMutex.isLocked()
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Closes every socket, stores every changed document, and stops. Upgrades are refused from the first moment. The
   * database pool must stay open until this resolves.
   */
  close(): Promise<void> {
    this.closed ??= this.shutdown();
    return this.closed;
  }

  private async shutdown(): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearInterval(timer);
    this.loopDelay.disable();
    for (const timer of this.unloadTimers.values()) clearTimeout(timer);
    this.unloadTimers.clear();
    for (const session of this.sessions.values()) if (session.timer) clearTimeout(session.timer);
    this.cleaner.stop();
    const connections = [...this.hocuspocus.documents.values()].flatMap((document) => document.getConnections());
    for (const entry of [...this.sockets]) this.closeSocket(entry, SERVER_RESTARTING);
    // Updates already received finish first; then the last connection of each document stores it.
    await Promise.allSettled(connections.map((connection) => connection.waitForPendingMessages()));
    const deadline = Date.now() + this.settings.shutdownMs;
    for (;;) {
      await delay(0);
      this.hocuspocus.flushPendingStores();
      this.hocuspocus.retryFailedStores();
      await Promise.allSettled([...this.writes, ...this.hocuspocus.unloadingDocuments.values()]);
      const pending = this.storing() || this.hocuspocus.failedStores.size > 0;
      if (!pending) break;
      if (Date.now() >= deadline) {
        this.deps.log.error(
          { documents: this.hocuspocus.failedStores.size },
          "Realtime documents were not all stored before shutdown",
        );
        break;
      }
      // A store that failed is tried again once a second, and at the deadline: the database is away, and each try logs.
      const wait = this.hocuspocus.failedStores.size ? SHUTDOWN_RETRY_MS : 10;
      await delay(Math.max(0, Math.min(wait, deadline - Date.now())));
    }
    this.hocuspocus.isShuttingDown = true;
    for (const entry of this.sockets) entry.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
