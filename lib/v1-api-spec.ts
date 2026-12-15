/**
 * The one list of /v1 routes, with what an agent needs to call each one.
 * `V1_ROUTES` (the wrong-path reply), `GET /v1` and `GET /v1/openapi.json` are all built from it.
 * `v1-api-spec.test.ts` checks it against the route files in `app/v1/` and the skill pages.
 * See docs/api-discovery-plan.md. Plain objects: no schema package.
 */
import { TALKBACK_ACTIONS } from "../phone/runner/contracts.mjs";
import { IDLE_MAX, IDLE_MIN } from "./shared/idle.ts";

export type FieldType = "string" | "integer" | "number" | "boolean" | "array" | "object";

export type Field = {
  name: string;
  /** Two types: the field takes either (webhook events: "*" or a list). */
  type: FieldType | readonly [FieldType, FieldType];
  required?: boolean;
  /** One short line: what the field does, its limits, and its default. */
  note?: string;
  /** The only values the field takes. */
  values?: readonly string[];
};

/** Who may call: an agent key or a dashboard session, no auth at all, or a short ticket in the URL. */
export type Auth = "key" | "none" | "ticket";

export type RouteSpec = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** `{id}` is a phone or webhook id. `{a|b}` is a fixed choice of one segment. */
  path: string;
  summary: string;
  auth: Auth;
  query?: readonly Field[];
  body?: readonly Field[];
  /** A request body that works. */
  example?: Record<string, unknown>;
  /** A short reply, for shape only. */
  reply?: Record<string, unknown>;
  /** Error codes this route often gives (see the errors page for each). */
  errors?: readonly string[];
  /** A skill page, relative to the skill folder. */
  docs?: string;
  /** The reply is not JSON (for example a PNG). */
  produces?: string;
  /** The request body is not JSON (for example raw bytes). */
  consumes?: string;
};

const PHONES = "references/tasks/phones.md";
const ADB = "references/tasks/adb.md";
const APPS = "references/tasks/apps.md";
const SHOTS = "references/tasks/screenshots.md";
const FEED = "references/tasks/live-feed.md";
const LINKS = "references/tasks/local-servers.md";
const PROXY = "references/tasks/proxy.md";
const SYSTEM = "references/tasks/system.md";
const DELETE = "references/tasks/delete-and-errors.md";
const DEVICE = "references/tasks/agent-device.md";
const NOTICES = "references/notices.md";

const KEY = (name: string, note: string): Field => ({ name, type: "string", required: true, note });
const UUID_KEY = KEY("key", "A new UUID for each job. The same key returns the same job.");

export const V1_API_SPEC: readonly RouteSpec[] = [
  // Discovery.
  { method: "GET", path: "/v1", auth: "none", summary: "This index. ?route=<METHOD /path> gives one route in full." },
  { method: "GET", path: "/v1/openapi.json", auth: "none", summary: "The OpenAPI 3.1 file for every route." },

  // Sign-in for agents (no key yet).
  { method: "POST", path: "/v1/agent/device", auth: "none", summary: "Start a device sign-in. Show the user the code and URL, then poll /v1/agent/device/token.",
    reply: { device_code: "…", user_code: "ABCD-1234", verification_uri: "https://emuly.xyz/device", interval: 5, expires_in: 600 }, errors: ["rate_limited"] },
  { method: "POST", path: "/v1/agent/device/token", auth: "none", summary: "Poll a device sign-in. Returns the agent key when the user approves.",
    body: [KEY("device_code", "From POST /v1/agent/device.")], example: { device_code: "…" },
    reply: { access_token: "emk_…", token_type: "Bearer" }, errors: ["authorization_pending", "slow_down", "expired_token", "access_denied"] },
  { method: "POST", path: "/v1/agent/setup-code", auth: "key", summary: "Make a one-time setup code that another agent can trade for a key." },
  { method: "POST", path: "/v1/agent/token", auth: "none", summary: "Trade a setup code for an agent key.",
    body: [KEY("code", "The setup code from the Copy prompt."), { name: "name", type: "string", note: "A name for the key, shown in the console." }],
    example: { code: "…", name: "Claude Code on laptop" }, errors: ["expired_token", "invalid_grant"] },

  // Account.
  { method: "GET", path: "/v1/cli", auth: "none", summary: "Download the emuly CLI (emuly.mjs, Node 22+).", produces: "text/javascript" },
  { method: "GET", path: "/v1/me", auth: "key", summary: "The signed-in account: github_login, name, avatar_url.", docs: PHONES },
  { method: "POST", path: "/v1/feedback", auth: "key", summary: "Send a bug report or idea to the Emuly team.",
    body: [{ name: "title", type: "string", required: true, note: "1 to 200 characters." },
      { name: "body", type: "string", note: "Up to 10000 characters." },
      { name: "kind", type: "string", values: ["bug", "idea", "other"], note: "Default other." }],
    example: { title: "Screenshot is slow after boot", body: "First call takes 9 s.", kind: "bug" }, reply: { ok: true, url: "https://emuly.userjot.com/…" } },
  { method: "GET", path: "/v1/usage", auth: "key", summary: "Estimated core-hours and storage used this month, and the allowance.", docs: PHONES },
  { method: "GET", path: "/v1/settings", auth: "key", summary: "Account settings (no secrets): idle timeout, default machine, agent delete permission.", docs: DELETE },
  { method: "PATCH", path: "/v1/settings", auth: "key", summary: "Change account settings. Dashboard session only: an agent key gets 403 (lib/data/settings-api.ts).",
    body: [{ name: "default_idle_min", type: "integer", note: `Minutes before an idle phone stops, ${IDLE_MIN} to ${IDLE_MAX}.` },
      { name: "default_machine", type: "string", note: "Codespace machine for new phones, or null for the default." },
      { name: "allowance_core_hours", type: "number", note: "Monthly core-hours you plan to use, 0 or more." },
      { name: "auto_stop_before_empty", type: "boolean", note: "Stop phones before the allowance runs out." },
      { name: "auto_keep", type: "boolean", note: "Agent calls reset the idle timer." },
      { name: "agent_delete_phones", type: "boolean", note: "Agents may delete phones without asking." }] },
  { method: "POST", path: "/v1/update/dismiss", auth: "key", summary: "Hide the current update notice.", docs: NOTICES },

  // Phones.
  { method: "GET", path: "/v1/phones", auth: "key", summary: "List phones with state, browser_url and notices. Call this first.",
    reply: { phones: [{ id: "phone-a1b2", state: "running", android: "ready", browser_url: "https://emuly.xyz/app/phones/phone-a1b2" }] }, docs: PHONES },
  { method: "POST", path: "/v1/phones", auth: "key", summary: "Create a phone (a new codespace). Uses core-hours: ask the user first.",
    body: [{ name: "idle_timeout_min", type: "integer", note: "Stop after this many idle minutes." },
      { name: "device_preset", type: "string", values: ["generic", "pixel_9", "pixel_9_pro", "small_phone", "galaxy_size", "pixel_tablet"], note: "Default generic." },
      { name: "play_store", type: "boolean", note: "true: a Google Play phone with the Play Store and no root. Default false. Fixed at create." }],
    example: { idle_timeout_min: 30, device_preset: "generic" }, errors: ["invalid_input", "github_refused", "limit_reached"], docs: PHONES },
  { method: "GET", path: "/v1/phones/{id}", auth: "key", summary: "One phone. With wait_for, the server holds the call until that state or timeout_s.",
    query: [{ name: "wait_for", type: "string", values: ["stopped", "running", "ready"] },
      { name: "timeout_s", type: "integer", note: "1 to 120. Call again while timed_out is true." }],
    reply: { id: "phone-a1b2", state: "running", android: "ready", done: true, timed_out: false }, errors: ["not_found", "invalid_input"], docs: PHONES },
  { method: "DELETE", path: "/v1/phones/{id}", auth: "key", summary: "Delete a phone. Off for agents unless the user allows it; else use delete-requests.",
    errors: ["forbidden", "not_found"], docs: DELETE },
  { method: "POST", path: "/v1/phones/{id}/start", auth: "key", summary: "Start a stopped phone. Then poll GET /v1/phones/{id}?wait_for=ready.", errors: ["github_refused", "not_found"], docs: PHONES },
  { method: "POST", path: "/v1/phones/{id}/stop", auth: "key", summary: "Stop a phone (202). Its apps and data stay.", docs: PHONES },
  { method: "POST", path: "/v1/phones/{id}/keep", auth: "key", summary: "Reset the idle timer so the phone does not stop while you work.", docs: PHONES },

  // Drive the phone.
  { method: "POST", path: "/v1/phones/{id}/adb", auth: "key", summary: "Run adb arguments on the phone (no serial). Reply: exit_code, stdout, stderr.",
    body: [{ name: "args", type: "array", required: true, note: "adb arguments as strings, for example [\"shell\",\"input\",\"tap\",\"540\",\"360\"]." },
      { name: "timeout_s", type: "integer", note: "Default 30." }],
    example: { args: ["shell", "getprop", "ro.build.version.release"], timeout_s: 30 },
    reply: { exit_code: 0, stdout: "16\n", stderr: "" }, errors: ["invalid_input", "phone_not_ready", "timeout", "output_too_large"], docs: ADB },
  { method: "POST", path: "/v1/phones/{id}/adb/upload", auth: "key", summary: "Run install, install-multiple or push with files from this computer (@file0, @file1).",
    // JSON, not multipart: the reply is a one-time ticket; the bytes then go straight to the phone.
    body: [{ name: "args", type: "array", required: true, note: "For example [\"push\",\"@file0\",\"/sdcard/Download/x.zip\"]." },
      { name: "files", type: "array", required: true, note: "List of {name, size, sha256}: size in bytes, sha256 as 64 lowercase hex characters." },
      { name: "timeout_s", type: "integer", note: "Default 30." }],
    reply: { url: "https://...", method: "PUT", headers: {}, expires_at: "2026-12-06T10:00:00.000Z" },
    errors: ["invalid_input", "upload_too_large", "phone_not_ready"], docs: APPS },
  { method: "GET", path: "/v1/phones/{id}/screenshot", auth: "key", summary: "A PNG of the screen.", produces: "image/png",
    query: [{ name: "scale", type: "number", note: "0.1 to 1. Use 0.5 to save tokens." }], errors: ["phone_not_ready", "timeout"], docs: SHOTS },
  { method: "POST", path: "/v1/phones/{id}/stream-ticket", auth: "key", summary: "A WebSocket URL for the live screen as H.264 video, with touch input. For bots that must react fast.",
    body: [{ name: "quality", type: "string", values: ["bot", "saver", "auto"], note: "Default bot: 720 px long side, 30 fps." },
      { name: "control", type: "boolean", note: "Default true. false makes a read-only feed." }],
    example: {},
    reply: { url: "wss://<codespace>-8791.app.github.dev/agent?ticket=...", relay: false, expires_in: 30, max_seconds: 1800, quality: "bot", control: true, protocol: 1 },
    errors: ["invalid_input", "forbidden", "phone_not_ready", "runner_update_required"], docs: FEED },
  { method: "GET", path: "/v1/phones/{id}/stream", auth: "key", summary: "The live feed through Emuly (WebSocket), when stream-ticket returns relay: true. Send the key as a Bearer header.",
    query: [{ name: "quality", type: "string", values: ["bot", "saver", "auto"] }, { name: "control", type: "string", values: ["0", "1"], note: "0 is read-only." }],
    docs: FEED },
  { method: "GET", path: "/v1/phones/{id}/ui", auth: "key", summary: "The UI tree as short nodes with text, bounds and tap points. Better than a screenshot for tapping.",
    query: [{ name: "all", type: "string", values: ["0", "1"], note: "1 keeps nodes with no text or action." }],
    reply: { package: "com.example", nodes: [{ text: "Sign in", tap: [540, 360], flags: ["clickable"] }] }, errors: ["ui_unavailable"], docs: ADB },
  { method: "POST", path: "/v1/phones/{id}/talkback", auth: "key", summary: "One TalkBack step: on, next, previous, activate and more. The reply gives what TalkBack said.",
    body: [{ name: "action", type: "string", required: true, values: [...TALKBACK_ACTIONS] },
      { name: "x", type: "integer", note: "focus only: screen pixels, for example a tap point from GET /ui." },
      { name: "y", type: "integer", note: "focus only." },
      { name: "rate", type: "number", note: "rate only: speech speed from 0.5 to 4. 1 is normal. It stays until the next rate step." }],
    example: { action: "next" },
    reply: { action: "next", spoken: "Sign in. Button", ms: 420 }, errors: ["talkback_off", "talkback_failed", "runner_update_required", "phone_not_ready"], docs: SHOTS },
  { method: "GET", path: "/v1/phones/{id}/agent-device", auth: "key", summary: "How to reach agent-device on this phone (screen, taps, snapshots).", docs: DEVICE },
  { method: "GET", path: "/v1/phones/{id}/app-events", auth: "key", summary: "Recent app events (crashes, ANRs, installs) from the phone." },
  { method: "GET", path: "/v1/phones/{id}/net-check", auth: "key", summary: "Test from the phone whether it can reach host:port. The fix says how to link it.",
    query: [{ name: "target", type: "string", required: true, note: "host:port, for example localhost:3000." }], docs: LINKS },

  // Delete with approval.
  { method: "POST", path: "/v1/phones/{id}/delete-requests", auth: "key", summary: "Ask the user to approve a delete. Show approve_url, then poll the request.",
    reply: { request_id: "…", approve_url: "https://emuly.xyz/…" }, docs: DELETE },
  { method: "GET", path: "/v1/phones/{id}/delete-requests/{requestId}", auth: "key", summary: "The state of a delete request. wait holds the call.",
    query: [{ name: "wait", type: "integer", note: "Seconds to hold, up to 25." }], docs: DELETE },

  // Links to the user's computer.
  { method: "GET", path: "/v1/phones/{id}/links", auth: "key", summary: "List port links from the phone to the user's computer.", docs: LINKS },
  { method: "POST", path: "/v1/phones/{id}/links", auth: "key", summary: "Link phone ports to the same ports on the user's computer. The CLI does this for you: emuly link.",
    body: [{ name: "ports", type: "array", required: true, note: "Port numbers, for example [3000]." },
      { name: "route", type: "string", values: ["ssh", "relay"] }], example: { ports: [3000] }, docs: LINKS },
  { method: "DELETE", path: "/v1/phones/{id}/links", auth: "key", summary: "Remove one link, or all links when port is not given.",
    query: [{ name: "port", type: "integer" }], docs: LINKS },
  { method: "GET", path: "/v1/phones/{id}/links/relay", auth: "ticket", summary: "WebSocket relay for links (used by the CLI).",
    query: [{ name: "ticket", type: "string", required: true }] },

  // Proxy.
  { method: "GET", path: "/v1/phones/{id}/proxy", auth: "key", summary: "The phone's network mode and counters.", docs: PROXY },
  { method: "POST", path: "/v1/phones/{id}/proxy", auth: "key", summary: "Send phone traffic through a link to the user's computer. The CLI does this: emuly proxy.",
    body: [{ name: "mode", type: "string", required: true, values: ["laptop"] }, { name: "port", type: "integer", required: true }],
    example: { mode: "laptop", port: 18792 }, docs: PROXY },
  { method: "DELETE", path: "/v1/phones/{id}/proxy", auth: "key", summary: "Back to the phone's own network.", docs: PROXY },
  { method: "POST", path: "/v1/phones/{id}/proxy/check", auth: "key", summary: "The exit IP through the current network path.", docs: PROXY },

  // /system and certificates.
  { method: "GET", path: "/v1/phones/{id}/system", auth: "key", summary: "Whether /system is writable, and the installed CA certificates.", docs: SYSTEM },
  { method: "POST", path: "/v1/phones/{id}/system/writable", auth: "key", summary: "Boot Android with a writable /system (202, restarts).", docs: SYSTEM },
  { method: "DELETE", path: "/v1/phones/{id}/system/writable", auth: "key", summary: "Back to a read-only /system (202, restarts).", docs: SYSTEM },
  { method: "POST", path: "/v1/phones/{id}/system/cert", auth: "key", summary: "Trust a CA certificate (for HTTPS inspection). No restart.",
    body: [{ name: "pem", type: "string", required: true, note: "-----BEGIN CERTIFICATE-----…" }], docs: SYSTEM },
  { method: "DELETE", path: "/v1/phones/{id}/system/cert", auth: "key", summary: "Remove a CA certificate.",
    query: [{ name: "name", type: "string", required: true, note: "<hash>.0 from GET /v1/phones/{id}/system." }], docs: SYSTEM },

  // Recording.
  { method: "POST", path: "/v1/phones/{id}/recording/{start|stop|mark|discard}", auth: "key", summary: "Start, stop, add a note to, or throw away a screen recording.",
    body: [{ name: "max_s", type: "integer", note: "start: 1 to 1800, default 600." },
      { name: "quality", type: "string", values: ["native"], note: "start: record at the real screen size." },
      { name: "text", type: "string", note: "mark: 1 to 500 characters." }],
    example: { max_s: 120 }, errors: ["no_recording"], docs: SHOTS },
  { method: "GET", path: "/v1/phones/{id}/recording/{status|file|grid|notes}", auth: "key", summary: "Recording state, the MP4 file, a frame grid image, or the notes. notes?format=srt gives SRT subtitles of what TalkBack spoke.", docs: SHOTS },

  // Apps.
  { method: "GET", path: "/v1/phones/{id}/apps", auth: "key", summary: "Installed apps with packageId and label.", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/apps/open", auth: "key", summary: "Open an app by its package id.",
    body: [{ name: "packageId", type: "string", required: true }], example: { packageId: "com.android.settings" }, errors: ["invalid_package", "launch_failed"], docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/apps/update", auth: "key", summary: "Update the phone's helper app. Repeat until status is ready.", docs: APPS },
  { method: "GET", path: "/v1/phones/{id}/app-installs", auth: "key", summary: "List install jobs.", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/app-installs", auth: "key", summary: "Install an APK from an HTTPS URL or an upload. Then poll the operation.",
    body: [{ name: "source", type: "string", required: true, values: ["url", "upload"] }, UUID_KEY,
      { name: "url", type: "string", note: "source url: a direct HTTPS link to the APK." },
      { name: "filename", type: "string", note: "source upload." }, { name: "totalBytes", type: "integer", note: "source upload." },
      { name: "sha256", type: "string", note: "source upload: 64 lowercase hex characters." },
      { name: "allowDowngrade", type: "boolean", note: "Install an older version over a newer one (adb install -d). Default false." }],
    query: [{ name: "direct", type: "string", values: ["1"], note: "source upload: also return a direct chunk ticket, for PUTs straight to the phone." }],
    example: { source: "url", key: "6f1c2d1e-8a7b-4c4d-9e2f-0a1b2c3d4e5f", url: "https://example.com/app.apk" }, docs: APPS },
  { method: "GET", path: "/v1/phones/{id}/app-installs/{operationId}", auth: "key", summary: "One install job. Poll until stage is succeeded, failed, cancelled, expired or interrupted.",
    query: [{ name: "direct", type: "string", values: ["1"], note: "Also return a direct upload ticket." }], docs: APPS },
  { method: "PUT", path: "/v1/phones/{id}/app-installs/{operationId}/content", auth: "key", summary: "Upload one chunk (4 MiB) of the APK through the Emuly relay. It has a daily limit per account (500 MB by default); over it, 429 relay_quota_exceeded names the direct upload.", consumes: "application/octet-stream", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/app-installs/{operationId}/complete", auth: "key", summary: "Finish an upload and start the install.", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/app-installs/{operationId}/cancel", auth: "key", summary: "Cancel an install job.", docs: APPS },

  // File fetches.
  { method: "GET", path: "/v1/phones/{id}/file-fetches", auth: "key", summary: "List file fetch jobs.", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/file-fetches", auth: "key", summary: "Download a file from an HTTPS URL onto the phone.",
    body: [UUID_KEY, { name: "url", type: "string", required: true }, { name: "dest", type: "string", required: true, note: "A path on the phone, for example /sdcard/Download/data.json." }],
    example: { key: "6f1c2d1e-8a7b-4c4d-9e2f-0a1b2c3d4e5f", url: "https://example.com/data.json", dest: "/sdcard/Download/data.json" }, docs: APPS },
  { method: "GET", path: "/v1/phones/{id}/file-fetches/{fetchId}", auth: "key", summary: "One fetch job. Poll until stage is done, failed or cancelled.", docs: APPS },
  { method: "POST", path: "/v1/phones/{id}/file-fetches/{fetchId}/cancel", auth: "key", summary: "Cancel a fetch (not while pushing).", docs: APPS },

  // Webhooks.
  { method: "GET", path: "/v1/webhooks", auth: "key", summary: "List webhooks and the event names.", docs: DELETE },
  { method: "POST", path: "/v1/webhooks", auth: "key", summary: "Add a webhook. The reply holds the signing secret once.",
    body: [{ name: "url", type: "string", required: true, note: "HTTPS." }, { name: "events", type: ["string", "array"], note: "\"*\" (the default) or a list of event names." }],
    example: { url: "https://example.com/emuly", events: "*" }, docs: DELETE },
  { method: "GET", path: "/v1/webhooks/{id}", auth: "key", summary: "One webhook (never its secret).", docs: DELETE },
  { method: "PATCH", path: "/v1/webhooks/{id}", auth: "key", summary: "Change a webhook. Dashboard session only.",
    body: [{ name: "url", type: "string" }, { name: "events", type: ["string", "array"], note: "\"*\" or a list of event names." }, { name: "enabled", type: "boolean" }, { name: "roll_secret", type: "boolean" }] },
  { method: "DELETE", path: "/v1/webhooks/{id}", auth: "key", summary: "Delete a webhook. Dashboard session only." },
  { method: "POST", path: "/v1/webhooks/{id}/test", auth: "key", summary: "Send a test event. Dashboard session only." },
  { method: "GET", path: "/v1/webhooks/{id}/deliveries", auth: "key", summary: "Recent deliveries of a webhook.",
    query: [{ name: "wait", type: "integer", note: "Seconds to hold for a new delivery." }] },
  { method: "POST", path: "/v1/webhooks/{id}/deliveries/{deliveryId}/resend", auth: "key", summary: "Send a delivery again. Dashboard session only." },
];

/** `METHOD /path` for one spec entry. */
export const routeKey = (route: Pick<RouteSpec, "method" | "path">) => `${route.method} ${route.path}`;

/** Pure: the spec entry for "METHOD /path". Ids may be real values or `{name}`; case and a trailing slash do not matter. */
export function findRoute(asked: string): RouteSpec | undefined {
  const [method = "", rawPath = ""] = asked.trim().split(/\s+/);
  const parts = rawPath.split("?")[0].replace(/\/+$/, "").split("/");
  return V1_API_SPEC.find(route => {
    if (route.method !== method.toUpperCase()) return false;
    const known = route.path.split("/");
    return known.length === parts.length && known.every((pattern, i) => {
      if (!pattern.startsWith("{")) return pattern === parts[i];
      const inner = pattern.slice(1, -1);
      if (!inner.includes("|")) return parts[i] !== "";
      return parts[i] === pattern || inner.split("|").includes(parts[i]);
    });
  });
}
