import { viewerSource, type Viewer } from "../auth/viewer-store.ts";
import type { DatabaseQueries } from "../data/async-database.ts";
import { HEARTBEAT } from "../shared/event-stream.ts";
import type { AppInstall } from "./phone-apps-contract.ts";
import type { LinksSummary } from "./links-state.ts";
import { FRESH_LINKS } from "./links-events.ts";
import { listPhones } from "./phones.ts";
import { readSyncError } from "./sync-gate.ts";
import { latestPhoneEventId, parseDisplaySize, readPhoneActions, readPhoneLog, type AgentActionEvent, type Display } from "./agent-actions-feed.ts";
import type { LogRow } from "../shared/log-row.ts";
import { viewVersion } from "./view-version.ts";

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;

/** The phone page's stream also carries that phone's agent actions. The route checked the phone is the user's. */
export type PhoneFeedOptions = {
  phoneId: string;
  afterActionId?: number | undefined;
  /** Reads the display size from the runner. Null when the runner cannot tell. */
  readDisplay: (userId: number, phoneId: string) => Promise<Display | null>;
  now?: () => number;
};

/** 400 ms for 30 s after an agent action, the old /actions speed. */
const ACTIVE_MS = 400;
const ACTIVE_FOR_MS = 30_000;
/**
 * For 5 min after the last agent action, a running phone's page reads at least this often, so the
 * next mark of the same agent shows within 1.5 s. After that the stream's own rules apply (4 s when
 * quiet): a steady 1.5 s for every open phone page was a Turso read each 1.5 s with no agent there.
 */
const RUNNING_MS = 1500;
const RUNNING_FOR_MS = 5 * 60_000;
/** A runner that could not tell the display size is asked again at most this often. */
const DISPLAY_RETRY_MS = 60_000;
/** One missed idle check can take 30 s. Leave room for the next check without replaying old marks. */
const ACTION_REPLAY_MS = 60_000;

export function dashboardEventReader(database: DatabaseQueries, session: Viewer, phone?: PhoneFeedOptions) {
  let previousVersion: unknown;
  let previousInstallVersion: unknown;
  let snapshot: Snapshot | undefined;
  let installs: Record<string, AppInstall> = {};
  let links: Record<string, LinksSummary> = {};
  const now = phone?.now ?? Date.now;
  /** Action cursor. Undefined until the first read seeds it, so older actions are never sent. */
  let cursor: number | undefined;
  /** The last read hit the batch limit, so read again even without a version change. */
  let moreActions = false;
  let display: Display | null = null;
  let displayTriedAt = -Infinity;
  let lastActionAt = -Infinity;
  /** Log cursor, seeded with the action cursor. It runs apart because it reads every kind of row. */
  let logCursor: number | undefined;
  let moreLog = false;
  const read = async () => {
    const authorized = await readChangeVersions(database, session);
    if (!authorized) return undefined;
    const plan = planReads({ version: previousVersion, installVersion: previousInstallVersion, hasSnapshot: snapshot !== undefined,
      seeded: cursor !== undefined, moreActions, moreLog }, { version: authorized.version, installVersion: authorized.install_version }, phone !== undefined);
    if (!plan.snapshot && !plan.pushed && !plan.actions && !plan.log) return HEARTBEAT;

    // An install push changes only install_version, so the costly phone reads are reused.
    // A links push changes it the same way. The reads run at once, so they add no wait.
    const [current, nextInstalls, nextLinks, seed, liveBatch, logBatch] = await Promise.all([
      plan.snapshot ? readSnapshot(database, session.userId) : Promise.resolve(snapshot!),
      plan.pushed ? readInstalls(database, session.userId) : Promise.resolve(installs),
      plan.pushed ? readLinks(database, session.userId) : Promise.resolve(links),
      plan.seed ? latestPhoneEventId(database, session.userId, phone!.phoneId) : Promise.resolve(undefined),
      plan.actions ? readPhoneActions(database, session.userId, phone!.phoneId, cursor!) : Promise.resolve(undefined),
      plan.log ? readPhoneLog(database, session.userId, phone!.phoneId, logCursor!) : Promise.resolve(undefined),
    ]);
    // Read the newest actions after seeding. Advancing to at least the seed skips expired or capped
    // replay rows while leaving any writes after this read for the next live tick.
    const after = phone?.afterActionId;
    const replay = seed !== undefined && after !== undefined && after < seed
      ? await readPhoneActions(database, session.userId, phone!.phoneId, after, new Date(now() - ACTION_REPLAY_MS).toISOString())
      : undefined;
    const batch = replay ?? liveBatch;
    // Keep the versions from before the reads so a concurrent write forces another snapshot.
    snapshot = current;
    installs = nextInstalls;
    links = nextLinks;
    previousVersion = authorized.version;
    previousInstallVersion = authorized.install_version;
    // The page renders the same key from the same data, so a reconnect with no change never renders.
    const message = { version: viewVersion(current.phones, current.syncError),
      changeKey: formatChangeKey(authorized.version, authorized.install_version), ...current, installs, links };
    if (!phone) return message;

    if (seed !== undefined) cursor = logCursor = seed;
    let log: LogRow[] = [];
    if (logBatch) {
      logCursor = logBatch.last;
      moreLog = logBatch.full;
      log = logBatch.log;
    }
    let actions: AgentActionEvent[] = [];
    if (batch) {
      cursor = Math.max(cursor!, batch.last);
      moreActions = !replay && batch.full;
      actions = batch.actions;
      display = parseDisplaySize(batch.displaySize);
      if (actions.length) lastActionAt = now();
      if (!display && actions.some(item => item.action.type === "tap" || item.action.type === "swipe")) display = await fillDisplay(phone);
    }
    return { ...message, actionCursor: cursor, actions, display, log };
  };

  /** Reads the size from the runner once and stores it, so later streams need no runner call. */
  async function fillDisplay({ phoneId, readDisplay }: PhoneFeedOptions): Promise<Display | null> {
    if (now() - displayTriedAt < DISPLAY_RETRY_MS) return null;
    displayTriedAt = now();
    const value = await readDisplay(session.userId, phoneId);
    if (!value) return null;
    // The 60 s wait is only for a runner that failed. After an agent changes `wm size`, the next tap reads at once.
    displayTriedAt = -Infinity;
    // display_size is not a dashboard column, so this write raises no version and causes no render.
    // A failed write only costs a runner call on the next stream.
    try {
      await database.execute({ sql: "UPDATE phones SET display_size = ? WHERE id = ? AND user_id = ?",
        args: [`${value.width}x${value.height}`, phoneId, session.userId] });
    } catch { /* The marks still use the value. */ }
    return value;
  }

  /** The wait before the next read. Without a phone it keeps the stream's own rules. */
  const nextDelay = (defaultMs: number) => {
    if (!phone) return defaultMs;
    const running = snapshot?.phones.some(item => item.id === phone.phoneId && item.state === "running") ?? false;
    return phoneReadDelay(defaultMs, now() - lastActionAt, running);
  };
  return Object.assign(read, { nextDelay });
}

/**
 * The user's change counters, or undefined when the session is no longer valid. Every phone change,
 * agent action (adb row), install and links push raises one of them. One small read.
 */
export async function readChangeVersions(database: DatabaseQueries, session: Viewer) {
  const viewer = viewerSource(session.id);
  return (await database.execute({
    sql: `SELECT COALESCE(c.version, 0) AS version, COALESCE(c.install_version, 0) AS install_version FROM ${viewer.table} s
      JOIN users u ON u.id = s.user_id LEFT JOIN user_changes c ON c.user_id = s.user_id
      WHERE s.id = ? AND s.user_id = ? AND u.blocked = 0 AND ${viewer.valid}`,
    args: [viewer.id, session.userId, new Date().toISOString()],
  })).rows[0];
}

/** The 30 s check of a tab whose stream is closed: one key that changes when anything changes. */
export async function changeKey(database: DatabaseQueries, session: Viewer): Promise<string | undefined> {
  const row = await readChangeVersions(database, session);
  return row ? formatChangeKey(row.version, row.install_version) : undefined;
}

function formatChangeKey(version: unknown, installVersion: unknown): string {
  return `${String(version)}.${String(installVersion)}`;
}

export type ReadState = { version: unknown; installVersion: unknown; hasSnapshot: boolean; seeded: boolean; moreActions: boolean; moreLog: boolean };

/** Which reads one tick needs. Pure, so each rule has a direct test. */
export function planReads(state: ReadState, current: { version: unknown; installVersion: unknown }, phone: boolean) {
  const snapshot = current.version !== state.version || !state.hasSnapshot;
  // An install or links push changes only installVersion, so the costly phone reads are reused.
  const pushed = snapshot || current.installVersion !== state.installVersion;
  // Each adb row raises the version, so a quiet tab reads no actions.
  const feed = phone && state.seeded;
  return { snapshot, pushed, seed: phone && !state.seeded, actions: feed && (snapshot || state.moreActions), log: feed && (snapshot || state.moreLog) };
}

/** The wait before the next read of a phone page. `sinceActionMs`: time since the last agent action. */
export function phoneReadDelay(defaultMs: number, sinceActionMs: number, running: boolean): number {
  if (sinceActionMs < ACTIVE_FOR_MS) return Math.min(defaultMs, ACTIVE_MS);
  if (running && sinceActionMs < RUNNING_FOR_MS) return Math.min(defaultMs, RUNNING_MS);
  return defaultMs;
}

async function readSnapshot(database: DatabaseQueries, userId: number) {
  const [phones, syncError] = await Promise.all([listPhones(userId, database), readSyncError(database, userId)]);
  return { phones, syncError };
}

/** The latest install of each running phone. The runner pushed it and the server checked it before storing. */
async function readInstalls(database: DatabaseQueries, userId: number) {
  // Only running phones, like readLinks: a stopped phone must not show the install of its last run.
  const rows = (await database.execute({ sql: `SELECT i.phone_id, i.state FROM phone_app_installs i JOIN phones p ON p.id = i.phone_id
    WHERE i.user_id = ? AND p.user_id = ? AND p.state = 'running'`, args: [userId, userId] })).rows;
  return Object.fromEntries(rows.map(row => [String(row.phone_id), JSON.parse(String(row.state)) as AppInstall])) as Record<string, AppInstall>;
}

/** The latest links summary of each running phone of this user. The server checked it before storing. */
async function readLinks(database: DatabaseQueries, userId: number) {
  const rows = (await database.execute({ sql: `SELECT l.phone_id, l.body FROM phone_links_state l JOIN phones p ON p.id = l.phone_id
    WHERE p.user_id = ? AND p.state = 'running' AND ${FRESH_LINKS}`, args: [userId] })).rows;
  return Object.fromEntries(rows.map(row => [String(row.phone_id), JSON.parse(String(row.body)) as LinksSummary])) as Record<string, LinksSummary>;
}
