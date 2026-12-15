import "server-only";
import { asyncDb } from "../data/async-db.ts";
import { viewerSource } from "../auth/viewer-store.ts";
import { getAccessToken } from "../github/github-token.ts";
import { openCodespacePort } from "../github/codespace-tunnel.ts";
import { createEmulyLinks, type RunnerPath, type AppsPath, type LinksPath, type AppsRequest, type AdbRequest, type ProxyRequest, type RecordingAction } from "./phone-link.ts";
import { agentDeviceInfo, agentDeviceTokenHash, agentDeviceTokenMatches } from "./agent-device.ts";
import { phoneObservations } from "./phone-observation.ts";
import { createActivity, androidIdleMs, ANDROID_IDLE_COMMAND } from "./last-activity.ts";
import { runnerSecret } from "./direct-ticket.ts";

const global = globalThis as unknown as { __emulyLinks?: ReturnType<typeof createEmulyLinks>; __emulyLinksVersion?: number; __emulyActivity?: ReturnType<typeof createActivity> };
const activity = () => global.__emulyActivity ??= createActivity(asyncDb());
const links = () => {
  if (global.__emulyLinksVersion !== 12) { global.__emulyLinks = undefined; global.__emulyLinksVersion = 12; }
  return global.__emulyLinks ??= createEmulyLinks({ token: getAccessToken, tunnel: openCodespacePort, runnerKey: name => runnerSecret(name),
  observations: phoneObservations(asyncDb()), activity: activity() });
  // Keep-awake is not here: the VM scheduler sends it (lib/phone/keep-awake.ts). The relay closes every 280 s, so a timer here could not last.
};
type CodespaceNeed = "active" | "running" | "ready";
const NEED_SQL: Record<CodespaceNeed, string> = {
  active: "state IN ('running', 'booting', 'stopping')",
  running: "state = 'running'",
  ready: "state = 'running' AND android_state = 'ready'",
};
/**
 * The codespace of this user's phone when the phone is in the needed state and the user is not
 * blocked. With `sessionId` (a viewer id), that session or agent key must also still be valid.
 */
async function codespaceFor(userId: number, id: string, { need, sessionId }: { need: CodespaceNeed; sessionId?: string }) {
  const viewer = sessionId ? viewerSource(sessionId) : null;
  const session = viewer ? `\n    AND EXISTS(SELECT 1 FROM ${viewer.table} s WHERE s.id = ? AND s.user_id = ? AND ${viewer.valid})` : "";
  const row = (await asyncDb().execute({ sql: `SELECT codespace_name FROM phones WHERE user_id = ? AND id = ? AND ${NEED_SQL[need]}
    AND EXISTS(SELECT 1 FROM users WHERE id = ? AND blocked = 0)${session}`,
    args: viewer ? [userId, id, userId, viewer.id, userId, new Date().toISOString()] : [userId, id, userId] })).rows[0] as unknown as { codespace_name: string } | undefined;
  if (!row) throw new Error("Phone is not available");
  return row.codespace_name;
}

/**
 * known: the codespace of a phone row the caller just read for this user and checked as ready.
 * Then the helper does not read the same row again (one Turso trip less per agent command).
 */
export async function runnerRequest(userId: number, id: string, path: RunnerPath, body?: Record<string, unknown>, query?: Record<string, string>, known?: string) {
  if (known) return links().request({ userId, id, codespaceName: known }, path, body, query);
  const codespaceName = await codespaceFor(userId, id, { need: "active" });
  return links().request({ userId, id, codespaceName }, path, body, query);
}
/**
 * Closes a user's direct (port 8791) streams on every running phone. Best effort: a phone that
 * can't be reached keeps no ticket longer than 30 s. Off when the direct path is off.
 * `viewer` (viewer-store.ts) closes only that browser's streams; a runner older than 84 closes all of them.
 */
export async function revokeDirect(userId: number, phoneId?: string, viewer?: string) {
  if (!process.env.EMULY_DIRECT_SECRET) return;
  const rows = (await asyncDb().execute({ sql: `SELECT id, codespace_name FROM phones WHERE user_id = ? AND state = 'running'${phoneId ? " AND id = ?" : ""}`,
    args: phoneId ? [userId, phoneId] : [userId] })).rows as unknown as { id: string; codespace_name: string }[];
  // At most 3 s, so a phone that does not answer can't slow down delete or logout.
  const limit = new Promise(resolve => setTimeout(resolve, 3_000).unref?.());
  await Promise.race([limit, Promise.allSettled(rows.map(row => links().request({ userId, id: row.id, codespaceName: row.codespace_name }, "/direct/revoke", viewer ? { userId, viewer } : { userId })
    .then(response => response.body?.cancel())))]);
}
export function closeRunner(userId: number, id: string, codespaceName: string, reason?: string) {
  links().close({ userId, id, codespaceName }, reason);
}

export async function runnerApps(userId: number, id: string, path: AppsPath, options: AppsRequest) {
  return links().apps({ userId, id, codespaceName: await readyCodespace(userId, id) }, path, options);
}

/** adb runs only on a phone that the runner already reports as running and ready. */
export async function runnerAdb(userId: number, id: string, input: AdbRequest, known?: string) {
  const codespaceName = known ?? await readyCodespace(userId, id);
  activity().mark({ userId, id });
  return links().adb({ userId, id, codespaceName }, input);
}

/** Screen recording calls. Recording needs Android ready; status, file and discard work while the phone runs. */
export async function runnerRecording(userId: number, id: string, action: RecordingAction, body?: Record<string, unknown>, known?: string) {
  if (known) return links().recording({ userId, id, codespaceName: known }, action, body);
  const codespaceName = await codespaceFor(userId, id, { need: action === "start" ? "ready" : "running" });
  return links().recording({ userId, id, codespaceName }, action, body);
}

/** Ms since the last touch or key in Android. It is not an action, so it does not mark activity. Null when unknown. */
export async function runnerAndroidIdleMs(userId: number, id: string, codespaceName: string) {
  const response = await links().adb({ userId, id, codespaceName }, { args: ANDROID_IDLE_COMMAND, timeout_s: 15 });
  if (!response.ok) return null;
  const result = await response.json() as { exit_code?: number; stdout?: string };
  return result.exit_code === 0 && typeof result.stdout === "string" ? androidIdleMs(result.stdout) : null;
}

/** The runner's agent-device proxy state. Any failure is shaped as unavailable by the caller. */
export async function runnerAgentDevice(userId: number, id: string, known?: string) {
  const codespaceName = known ?? await readyCodespace(userId, id);
  const response = await links().request({ userId, id, codespaceName }, "/agent-device-info");
  const info = await response.json() as unknown;
  // Remember only the token this caller is about to receive, and never the token itself.
  const token = agentDeviceInfo(info)?.token;
  await asyncDb().execute({ sql: "UPDATE phones SET agent_device_token_hash = ? WHERE user_id = ? AND id = ?",
    args: [token ? agentDeviceTokenHash(token) : null, userId, id] });
  return info;
}

/** The agent-device proxy authenticates with its own token, so the phone is found by id alone. */
export async function runnerProxy(id: string, token: string, path: string, init: ProxyRequest,
  onResponse?: (userId: number, status: number) => Promise<void>) {
  const row = (await asyncDb().execute({ sql: `SELECT p.user_id AS user_id, p.codespace_name AS codespace_name,
    p.agent_device_token_hash AS token_hash
    FROM phones p JOIN users u ON u.id = p.user_id
    WHERE p.id = ? AND p.state = 'running' AND p.android_state = 'ready' AND u.blocked = 0`,
    args: [id] })).rows[0] as unknown as { user_id: number; codespace_name: string; token_hash: string | null } | undefined;
  if (!row || !agentDeviceTokenMatches(row.token_hash, token)) throw new Error("Phone is not available");
  const response = await links().proxy({ userId: row.user_id, id, codespaceName: row.codespace_name }, path, init);
  // A rotated token invalidates the digest; drop it so the agent fetches a fresh one.
  if (response.status === 401) await asyncDb().execute({ sql: `UPDATE phones SET agent_device_token_hash = NULL
    WHERE id = ? AND agent_device_token_hash = ?`, args: [id, row.token_hash] }).catch(() => {});
  if (onResponse) await onResponse(row.user_id, response.status).catch(() => {});
  return response;
}

/** A lease on the runner's private stream socket. sessionId: a viewer id (viewer-store.ts) that must still be valid; /v1 agents pass none. */
export async function runnerStream(userId: number, id: string, sessionId?: string) {
  return links().stream({ userId, id, codespaceName: await codespaceFor(userId, id, { need: "ready", sessionId }) });
}

const readyCodespace = (userId: number, id: string) => codespaceFor(userId, id, { need: "ready" });

const runningCodespace = (userId: number, id: string) => codespaceFor(userId, id, { need: "running" });

/** Link and net-check calls to the runner. Links work while Android boots; net-check needs Android. */
export async function runnerLinks(userId: number, id: string, path: LinksPath, body?: Record<string, unknown>) {
  const codespaceName = await runningCodespace(userId, id);
  return { codespaceName, response: await links().links({ userId, id, codespaceName }, path, body) };
}

/** The runner end of a Route B relay. */
export async function runnerRelay(userId: number, id: string, ports: number[]) {
  const codespaceName = await runningCodespace(userId, id);
  return links().relay({ userId, id, codespaceName }, ports);
}
