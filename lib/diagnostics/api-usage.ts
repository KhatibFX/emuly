import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseId } from "./release.ts";
import type { Client } from "@libsql/client";
import { V1_ROUTES } from "../v1-routes.ts";
import { ERROR_CODES } from "../error-codes.ts";
import { AGENT_RUNBOOK_VERSION, skillVersion } from "../agent-runbook.ts";

/**
 * Anonymous /v1 API usage counts, so we can see which routes agents use, how fast they are,
 * which calls fail and which call patterns waste time.
 *
 * Anonymity rules (docs/diagnostics-overhaul-plan.md):
 * - No user, phone, key, codespace or IP is stored. Paths become route templates
 *   ("POST /v1/phones/{id}/adb"). Error codes come from a fixed list.
 * - Only the UTC day is stored, never the time of day. Rows are counters, not events.
 * - Reports hide any group with fewer than MIN_GROUP samples.
 * - The pattern detector keeps a short in-memory window per caller, keyed by a hash that is never
 *   stored. It ends with the function instance.
 *
 * Speed: nothing here is awaited by a request. Counts go to an in-memory map. One background
 * flush writes them in a single batch, and concurrent requests share that flush.
 */

export const MIN_GROUP = 10;
const ROUTE_LIMIT = 64;
export const apiClients = ["cli", "skill", "browser", "curl", "other"] as const;
export const apiAuth = ["agent_key", "session", "none"] as const;
export const apiPatterns = ["poll_after_wait", "retry_same_route", "screenshot_burst", "unknown_route", "old_client",
  // Update hints sent, and downloads that show an update or install happened.
  "skill_hint_sent", "cli_hint_sent", "skill_download", "cli_download", "old_cli",
  // The GitHub star toast on the phone page (lib/shared/star-prompt.ts).
  "star_prompt_shown", "star_prompt_closed", "star_prompt_starred",
  // The dashboard events stream (/app/events): opens, seconds open, idle closes, and the 30 s checks
  // a closed tab sends (`_changed`: the check found a change and the tab opened its stream again).
  "events_open", "events_seconds", "events_idle_close", "events_check", "events_check_changed",
  // Why GET /ui gave ui_unavailable (phone/runner/ui-tree.mjs uiFailureReason).
  "ui_unavailable_adb_dump", "ui_unavailable_null_root", "ui_unavailable_busy", "ui_unavailable_timeout", "ui_unavailable_no_tree", "ui_unavailable_keyboard",
  // TalkBack use (POST /talkback on), and the Piper voice install on the first on of a phone.
  "talkback_on", "talkback_piper_installed", "talkback_piper_failed", "talkback_piper_slow"] as const;
export type ApiPattern = typeof apiPatterns[number];
/** Error codes worth counting. Any other value in a response body becomes "other". */
const knownErrors = new Set<string>(ERROR_CODES);

const templates = V1_ROUTES.map(route => {
  const [method, path] = route.split(" ") as [string, string];
  const parts = path.split("/").map(part => {
    if (!part.startsWith("{")) return part.replace(/[.*+?^$()[\]\\]/g, "\\$&");
    const choices = part.slice(1, -1).split("|");
    return choices.length > 1 ? `(?:${choices.join("|")})` : "[^/]+";
  });
  return { route, method, pattern: new RegExp(`^${parts.join("/")}/?$`) };
});

/** The route template for a request, or "unknown". Never the real path, which holds ids. */
function routeTemplate(method: string, pathname: string): string {
  const upper = method.toUpperCase();
  const match = templates.find(t => (t.method === upper || (upper === "HEAD" && t.method === "GET")) && t.pattern.test(pathname));
  return match ? match.route : `${upper} unknown`;
}

/**
 * The first 7 hex of the SHA-256 of this server's bin/emuly.mjs, the same hash the CLI sends in
 * X-Emuly-Client (CR removed, as app/v1/cli/route.ts serves it). Null when the file is not there.
 */
let cliHashCache: string | null | undefined;
export function serverCliHash(read = () => readFileSync(join(process.cwd(), "bin", "emuly.mjs"), "utf8")): string | null {
  // next.config.ts sets this at build time: on Vercel only /v1/cli ships bin/emuly.mjs.
  if (process.env.EMULY_CLI_SHA7) return process.env.EMULY_CLI_SHA7;
  if (cliHashCache !== undefined && process.env.NODE_ENV === "production") return cliHashCache;
  try { cliHashCache = createHash("sha256").update(read().split(String.fromCharCode(13)).join("")).digest("hex").slice(0, 7); }
  catch { cliHashCache = null; }
  return cliHashCache;
}

/** The kind of client, from headers only. The CLI sends X-Emuly-Client, the skill sends X-Emuly-Skill. */
function clientOf(headers: Headers): { client: typeof apiClients[number]; version: string } {
  const skill = headers.get("x-emuly-skill"), cli = headers.get("x-emuly-client");
  // The CLI sends cli/<first 7 hex of its own SHA-256>, the same hash it uses to update itself.
  if (cli?.startsWith("cli")) return { client: "cli", version: /^cli\/([a-f0-9]{7})$/.exec(cli)?.[1] ?? "unknown" };
  // The skill sends 12 hex digits of its own hash (lib/agent-runbook.ts skillVersion). Older skills sent a date.
  if (skill) return { client: "skill", version: /^[0-9a-f]{12}$/.test(skill) || /^\d{4}-\d\d-\d\d(\.\d{1,3})?$/.test(skill) ? skill : "unknown" };
  const agent = headers.get("user-agent") ?? "";
  // PowerShell's Invoke-RestMethod sends "Mozilla/5.0 (Windows NT …) WindowsPowerShell/5.1": not a browser.
  if (/\b(Windows)?PowerShell\//i.test(agent)) return { client: "other", version: "unknown" };
  if (/^Mozilla\//.test(agent)) return { client: "browser", version: "unknown" };
  if (/^curl\//i.test(agent)) return { client: "curl", version: "unknown" };
  return { client: "other", version: "unknown" };
}

function authOf(headers: Headers): typeof apiAuth[number] {
  if (/^Bearer\s+\S/i.test(headers.get("authorization") ?? "")) return "agent_key";
  return /(^|;\s*)(__Host-)?emuly_session=/.test(headers.get("cookie") ?? "") ? "session" : "none";
}

export const bucketOf = (ms: number) => ms <= 0 ? 0 : 2 ** Math.ceil(Math.log2(Math.min(ms, 86_400_000)));
export const errorOf = (code: unknown) => typeof code !== "string" ? "other" : knownErrors.has(code) ? code : "other";
const day = (now: number) => new Date(now).toISOString().slice(0, 10);

/** `route`: a fixed label for a call that is not a /v1 request, such as "ACTION phone.delete" for a dashboard server action. */
export type ApiCall = { method: string; pathname: string; headers: Headers; status: number; durationMs: number; error?: unknown; now?: number; route?: string };

/** Short in-memory windows per caller. The key is a hash of the auth header; it is never stored. */
type Window = { last?: { route: string; at: number; failed: boolean; phone?: string }; shots: number[]; burstAt?: number; waitAt: Map<string, number> };

export function createApiUsage(database: () => Client, schedule: (task: Promise<unknown>) => void = () => {}) {
  const counts = new Map<string, number>();
  /** Bytes per day and route: [in, out]. These bytes are Vercel Fast Origin Transfer. */
  const sums = new Map<string, [number, number]>();
  const windows = new Map<string, Window>();
  let flushing: Promise<void> | undefined;
  /** Time to update: the last skill state per stored caller hash, so a write happens only on a change. */
  const skillState = new Map<string, "old" | "new">();
  const updates: { sql: string; args: (string | number)[] }[] = [];

  /**
   * Records when a caller first sent an old skill version, and when it first sent the newest one
   * after that. The stored id is a hash of the in-memory caller hash, never the key itself.
   */
  function trackSkill(caller: string, version: string, old: boolean, now: number) {
    const id = createHash("sha256").update(`skill-update:${caller}`).digest("base64url").slice(0, 16);
    const state = old ? "old" : "new";
    if (skillState.get(id) === state) return;
    skillState.set(id, state);
    if (skillState.size > 5_000) skillState.delete(skillState.keys().next().value!);
    const minute = Math.floor(now / 60_000) * 60_000;
    updates.push(old
      ? { sql: "INSERT INTO diagnostic_skill_updates (caller, old_version, old_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", args: [id, version, minute] }
      : { sql: "UPDATE diagnostic_skill_updates SET new_at = ? WHERE caller = ? AND new_at IS NULL", args: [minute, id] });
  }

  function add(key: unknown[], amount = 1) {
    const text = JSON.stringify(key);
    counts.set(text, (counts.get(text) ?? 0) + amount);
  }

  function patterns(call: ApiCall, route: string, now: number, caller: string, client: string, version: string): ApiPattern[] {
    const found: ApiPattern[] = [];
    if (route.endsWith(" unknown")) found.push("unknown_route");
    if (client === "skill" && version !== "unknown") {
      const old = /^[0-9a-f]{12}$/.test(version) ? version !== skillVersion() : version < AGENT_RUNBOOK_VERSION;
      if (old) found.push("old_client");
      if (caller) trackSkill(caller, version, old, now);
    }
    if (client === "cli" && version !== "unknown") {
      const latest = serverCliHash();
      if (latest && version !== latest) found.push("old_cli");
    }
    if (!caller) return found;
    const w: Window = windows.get(caller) ?? { shots: [], waitAt: new Map() };
    windows.set(caller, w);
    // The phone id is used only inside this window, to match a poll to the call before it.
    const phone = /^\/v1\/phones\/([^/]+)/.exec(call.pathname)?.[1];
    if (w.last && w.last.route === route && w.last.failed && now - w.last.at < 5_000) found.push("retry_same_route");
    if (route === "GET /v1/phones/{id}" && phone && now - (w.waitAt.get(phone) ?? -Infinity) < 2_000) found.push("poll_after_wait");
    if (/^POST \/v1\/phones\/\{id\}\/(start|stop)$/.test(route) && phone) w.waitAt.set(phone, now);
    if (route === "GET /v1/phones/{id}/screenshot") {
      w.shots = w.shots.filter(at => now - at < 60_000).concat(now);
      if (w.shots.length > 10 && now - (w.burstAt ?? -Infinity) > 60_000) { found.push("screenshot_burst"); w.burstAt = now; }
    }
    w.last = { route, at: now, failed: call.status >= 400, phone };
    if (windows.size > 5_000) windows.delete(windows.keys().next().value!);
    return found;
  }

  function start() {
    if (flushing) return;
    flushing = flush().finally(() => { flushing = undefined; });
    schedule(flushing);
  }

  async function flush() {
    while (counts.size || sums.size || updates.length) {
      const rows = [...counts].slice(0, ROUTE_LIMIT);
      for (const [key] of rows) counts.delete(key);
      const byteRows = [...sums].slice(0, ROUTE_LIMIT);
      for (const [key] of byteRows) sums.delete(key);
      const statements = byteRows.map(([key, [bytesIn, bytesOut]]) => ({
        sql: `INSERT INTO diagnostic_api_bytes VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE
          SET bytes_in = bytes_in + excluded.bytes_in, bytes_out = bytes_out + excluded.bytes_out`,
        args: [...JSON.parse(key) as string[], bytesIn, bytesOut] }));
      statements.push(...rows.map(([key, n]) => {
        const value = JSON.parse(key) as (string | number)[];
        return value[0] === "pattern"
          ? { sql: `INSERT INTO diagnostic_api_patterns VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET samples = samples + excluded.samples`, args: [value[1]!, value[2]!, n] }
          : { sql: `INSERT INTO diagnostic_api VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET samples = samples + excluded.samples`, args: [...value, n] };
      }));
      statements.push(...updates.splice(0, ROUTE_LIMIT));
      try { await database().batch(statements, "write"); }
      catch { /* Counts are best effort. A failed batch never reaches a request. */ }
    }
  }

  return {
    /** Counts one call. Returns at once; the write happens in the background. */
    record(call: ApiCall, caller = "") {
      try {
        const now = call.now ?? Date.now(), route = call.route ?? routeTemplate(call.method, call.pathname);
        const { client, version } = clientOf(call.headers);
        const status = call.status >= 500 ? "5xx" : call.status >= 400 ? "4xx" : call.status >= 300 ? "3xx" : "2xx";
        add([day(now), releaseId(), route, client, version, authOf(call.headers), status,
          call.status >= 400 ? errorOf(call.error) : "none", bucketOf(call.durationMs)]);
        for (const pattern of patterns(call, route, now, caller, client, version)) add(["pattern", day(now), pattern]);
      } catch { return; }
      start();
    },
    /** Counts one pattern that the caller found itself, such as a hint that a reply carried. `amount` adds more than 1. */
    pattern(name: ApiPattern, now = Date.now(), amount = 1) {
      try { add(["pattern", day(now), name], Math.max(0, Math.round(amount))); } catch { return; }
      start();
    },
    /**
     * Adds the bytes of one call. `route` is a /v1 path (made a template here) or a fixed label
     * such as "GET /app/events". Returns at once; the write joins the same background batch.
     */
    bytes(method: string, pathname: string, bytesIn: number, bytesOut: number, now = Date.now()) {
      try {
        const route = pathname.startsWith("/v1/") ? routeTemplate(method, pathname) : `${method.toUpperCase()} ${pathname}`;
        const key = JSON.stringify([day(now), route]), sum = sums.get(key) ?? [0, 0];
        sum[0] += bytesIn; sum[1] += bytesOut;
        sums.set(key, sum);
      } catch { return; }
      start();
    },
    /** Resolves when the counts in memory are written. For tests. */
    async settled() { while (flushing) await flushing; },
  };
}

/** Anonymous usage reports. Groups with fewer than MIN_GROUP samples are hidden. */
export async function apiUsageReport(database: Pick<Client, "execute">, days = 7) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const routes = (await database.execute({ sql: `SELECT route, client, status_class, error_code, sum(samples) AS samples,
    group_concat(bucket_ms || ':' || samples) AS buckets FROM diagnostic_api WHERE day >= ?
    GROUP BY route, client, status_class, error_code HAVING sum(samples) >= ? ORDER BY samples DESC LIMIT 200`, args: [since, MIN_GROUP] })).rows;
  const patterns = (await database.execute({ sql: `SELECT pattern, sum(samples) AS samples FROM diagnostic_api_patterns WHERE day >= ?
    GROUP BY pattern HAVING sum(samples) >= ? ORDER BY samples DESC`, args: [since, MIN_GROUP] })).rows;
  return {
    routes: routes.map(r => ({ route: r.route, client: r.client, status: r.status_class, error: r.error_code, samples: Number(r.samples),
      p50Ms: percentile(String(r.buckets), 0.5), p95Ms: percentile(String(r.buckets), 0.95) })),
    patterns: patterns.map(r => ({ pattern: r.pattern, samples: Number(r.samples) })),
  };
}

/** Percentile as a bucket upper bound, from "bucket:samples" pairs. */
function percentile(pairs: string, p: number) {
  const list = pairs.split(",").map(pair => pair.split(":").map(Number) as [number, number]).sort((a, b) => a[0] - b[0]);
  const total = list.reduce((sum, [, n]) => sum + n, 0);
  let seen = 0;
  for (const [bucket, n] of list) { seen += n; if (seen >= total * p) return bucket; }
  return null;
}
