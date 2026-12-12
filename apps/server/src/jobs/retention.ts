import { writeAudit } from "../audit.ts";
import { handlesOf } from "../auth/sessions.ts";
import { withTransaction, type Db } from "../db/pool.ts";
import type { RealtimeBridge } from "../realtime/bridge.ts";
import { lockWorkshop } from "../workshops/queries.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Expired and revoked codes stay listed this long, so facilitators can see what happened to them. */
export const CODE_KEEP_MS = 30 * DAY_MS;
/** Workshops purged per run, so one run stays short; the next run picks up the rest. */
const PURGE_BATCH = 200;

export interface RetentionResult {
  workshopsPurged: number;
  sessionsDeleted: number;
  codesDeleted: number;
}

export interface RetentionLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** Deletes one workshop past its purge date. Returns false if it is gone or its date was moved meanwhile. */
async function purgeWorkshop(db: Db, bridge: RealtimeBridge, workshopId: string, now: Date): Promise<boolean> {
  const ended = await withTransaction(db, async (tx) => {
    if ((await lockWorkshop(tx, workshopId)) === null) return null;
    const due = await tx.query("SELECT 1 FROM workshops WHERE id = $1 AND purge_after <= $2", [workshopId, now]);
    if (!due.rowCount) return null;
    const sessions = await tx.query<{ id_hash: Buffer }>(
      "DELETE FROM sessions WHERE workshop_id = $1 RETURNING id_hash",
      [workshopId],
    );
    // Cascades to tables, members, codes, and documents.
    await tx.query("DELETE FROM workshops WHERE id = $1", [workshopId]);
    await writeAudit(tx, { action: "workshop.purged", actor: { kind: "system" }, workshopId });
    return handlesOf(sessions.rows);
  });
  if (ended === null) return false;
  await bridge.onSessionsEnded(ended);
  await bridge.onWorkshopDeleted(workshopId);
  return true;
}

/**
 * The retention job (docs/architecture.md, "Background jobs"): deletes workshops whose purge date has passed, expired
 * sessions, and codes that expired or were revoked more than 30 days ago. Each purge is audited with the workshop id
 * only.
 */
export async function runRetention(
  db: Db,
  bridge: RealtimeBridge,
  now = new Date(),
  /** Asked between one deletion and the next: a run that should stop leaves the rest to the next run. */
  stopping: () => boolean = () => false,
): Promise<RetentionResult> {
  const result: RetentionResult = { workshopsPurged: 0, sessionsDeleted: 0, codesDeleted: 0 };
  const due = await db.query<{ id: string }>(
    "SELECT id FROM workshops WHERE purge_after <= $1 ORDER BY purge_after LIMIT $2",
    [now, PURGE_BATCH],
  );
  for (const { id } of due.rows) {
    if (stopping()) return result;
    if (await purgeWorkshop(db, bridge, id, now)) result.workshopsPurged += 1;
  }
  if (stopping()) return result;

  // Rows another transaction holds, such as a workshop deletion in progress, are skipped rather than waited for:
  // waiting on rows locked in another order could deadlock. Whatever is left goes at the next run.
  const sessions = await db.query<{ id_hash: Buffer }>(
    `DELETE FROM sessions WHERE id_hash IN (
       SELECT id_hash FROM sessions WHERE expires_at <= $1 FOR UPDATE SKIP LOCKED
     ) RETURNING id_hash`,
    [now],
  );
  result.sessionsDeleted = sessions.rowCount ?? 0;
  await bridge.onSessionsEnded(handlesOf(sessions.rows));
  if (stopping()) return result;

  const cutoff = new Date(now.getTime() - CODE_KEEP_MS);
  const codes = await db.query(
    `DELETE FROM join_codes WHERE id IN (
       SELECT id FROM join_codes WHERE expires_at < $1 OR revoked_at < $1 FOR UPDATE SKIP LOCKED
     )`,
    [cutoff],
  );
  result.codesDeleted = codes.rowCount ?? 0;
  return result;
}

/** How long a stop waits for a run in progress: one deletion takes milliseconds. */
export const RETENTION_STOP_WAIT_MS = 2_000;

export interface RetentionSchedule {
  /**
   * Stops scheduling. A run in progress stops before its next deletion, and this waits for it, but no longer than
   * the schedule's `stopWaitMs`: a run waiting on a database that does not answer must not hold up a shutdown. What
   * a run left undone goes at the next server's first run.
   */
  stop(): Promise<void>;
}

export interface RetentionScheduleOptions {
  db: Db;
  bridge: RealtimeBridge;
  log: RetentionLogger;
  intervalMs?: number;
  /** Delay before the first run, so startup is not slowed by it. */
  firstRunMs?: number;
  /** The longest `stop` waits for a run in progress. */
  stopWaitMs?: number;
  /** The run itself, for tests. */
  run?: typeof runRetention;
}

/** Runs the retention job shortly after startup and then every hour. Runs never overlap. */
export function scheduleRetention(options: RetentionScheduleOptions): RetentionSchedule {
  const { db, bridge, log, intervalMs = HOUR_MS, firstRunMs = 60_000, stopWaitMs = RETENTION_STOP_WAIT_MS } = options;
  const runOnce = options.run ?? runRetention;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const run = async () => {
    try {
      const result = await runOnce(db, bridge, new Date(), () => stopped);
      if (result.workshopsPurged || result.sessionsDeleted || result.codesDeleted) {
        log.info({ ...result }, "Retention run finished");
      }
    } catch (err) {
      log.error({ err }, "Retention run failed; it runs again at the next interval");
    }
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = run().finally(() => {
        running = null;
        schedule(intervalMs);
      });
    }, delay);
    // The job never keeps the process alive on its own.
    timer.unref();
  };

  schedule(firstRunMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (!running) return;
      let wait: NodeJS.Timeout | undefined;
      const waited = new Promise<"waited">((resolve) => {
        wait = setTimeout(() => resolve("waited"), stopWaitMs);
        wait.unref();
      });
      try {
        if ((await Promise.race([running, waited])) === "waited") {
          log.warn({ waitedMs: stopWaitMs }, "Retention run still in progress at shutdown; going on without it");
        }
      } finally {
        clearTimeout(wait);
      }
    },
  };
}
