/**
 * Help for agents in /v1 error replies (docs/agent-experience-plan.md, Phase 1).
 *
 * Every error keeps its `error` code and `message`. This file only adds fields:
 * - `fix`: the next call the agent can make alone, with real ids filled in. Never a key or a token.
 * - `needs_user` / `user_url`: when only the user can do the step.
 * - `retry_after` / `max_retries`: when a retry is the fix.
 * - `if_fix_fails`: the step after a fix that did not work.
 * - `use_cli`: how to install the Emuly CLI, when the caller is not the CLI and not the browser.
 *
 * The route wrapper (lib/diagnostics/api-usage-route.ts) calls `addAgentHelp` on each JSON error,
 * so new routes get the help without extra code. Fields a route already set are never replaced,
 * with one exception: the generic "Phone not found." message gets the phone id (see `not_found`).
 * `docs` links to the section for the code in the skill's errors page. Failed install and file fetch
 * jobs in 200 replies get `docs` too, and failed installs get a next step in `hint` (`addJobHelp`).
 */

import { errorDocsUrl, isErrorCode } from "./error-codes.ts";
import { phonePath, startThenWait, waitStopped } from "./phone/phone-not-ready.ts";
import { IDEMPOTENCY_KEY } from "./phone/phone-adb-contract.ts";

export type Fix = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
  then?: Fix;
  repeat_until?: Record<string, unknown>;
  every_s?: number;
  max_tries?: number;
};

export type Caller = "cli" | "skill" | "browser" | "powershell" | "curl" | "other";

const ISSUE_URL = "https://github.com/codewarnab/emuly/issues/new";

/**
 * The caller, from headers only. A wrong guess costs one extra field, never a different status.
 * PowerShell's User-Agent starts with "Mozilla/5.0", so it is checked before the browser rule.
 */
export function callerOf(headers: Headers): Caller {
  if (headers.get("x-emuly-client")?.startsWith("cli")) return "cli";
  const agent = headers.get("user-agent") ?? "";
  if (/\b(Windows)?PowerShell\//i.test(agent)) return "powershell";
  if (headers.get("x-emuly-skill")) return "skill";
  const bearer = /^Bearer\s+\S/i.test(headers.get("authorization") ?? "");
  if (!bearer && /^Mozilla\//.test(agent)) return "browser";
  if (/^curl\//i.test(agent)) return "curl";
  return "other";
}

/** Where the skill and the help install the CLI, so each new chat finds the same copy. */
export const CLI_PATH = "~/.config/emuly/emuly.mjs";

/** PowerShell does not expand ~ inside an argument to a native program such as curl.exe or node. */
const cliPath = (caller: Caller) => caller === "powershell" ? CLI_PATH.replace("~/", "$HOME/") : CLI_PATH;

/** The `use_cli` block: how to get the CLI from this same server, for this caller's shell. */
export function useCli(caller: Caller, baseUrl: string, args = "login") {
  const base = baseUrl.replace(/\/$/, "");
  const path = cliPath(caller);
  return {
    why: "The Emuly CLI signs in, retries and picks the upload route for you, so most of these errors do not happen.",
    install: caller === "powershell"
      ? `curl.exe -fsSL ${base}/v1/cli --create-dirs -o ${path}`
      : `curl -fsSL ${base}/v1/cli --create-dirs -o ${path}`,
    check_sha256: "Compare the file's SHA-256 with the X-Emuly-Cli-Sha256 response header.",
    then: `node ${path} ${args}`,
    needs: "Node 22 or newer. Without Node, ignore this and keep calling the API.",
  };
}

/**
 * Help for an adb command that may have run, when a retry key cannot be trusted: check the screen first.
 * Used without a key, and when the runner gave no `ran` (an old runner ignores the key, so a retry
 * with the same key would run the command again).
 */
export function checkScreenFirst(id: string, keyed: boolean): Record<string, unknown> {
  return {
    fix: { method: "GET", path: `${phonePath(id)}/screenshot` },
    if_fix_fails: keyed ? { same_request: true, same_idempotency_key: true } : { send_again: true, new_idempotency_key: true },
    max_retries: 1,
    hint: keyed
      ? "The command may have run, and this phone may not keep the Idempotency-Key. Check the screen first. Send it again only if the change is not there."
      : "The command may have run. Check the screen first. Send it again only if the change is not there, with an Idempotency-Key header.",
  };
}

/** The phone id in a /v1/phones/{id}/... path, or undefined. */
function phoneIdOf(pathname: string) {
  const id = /^\/v1\/phones\/([^/]+)/.exec(pathname)?.[1];
  if (!id) return undefined;
  try { return decodeURIComponent(id); } catch { return undefined; }
}

const has = (body: Record<string, unknown>, key: string) => body[key] !== undefined;

type HelpContext = { status: number; pathname: string; headers: Headers; baseUrl: string; retryAfter?: string | null };
/** One code's help. `out` is the body being built; `id` is the phone in the path, if any. */
type Helper = (out: Record<string, unknown>, id: string | undefined, context: HelpContext) => void;

/**
 * Adds help fields to one JSON error body. Pure: the same input gives the same output.
 * Order: Retry-After, then the lost-adb-reply help, then the code's own helper, then docs and use_cli.
 */
export function addAgentHelp(body: Record<string, unknown>, context: HelpContext): Record<string, unknown> {
  const code = typeof body.error === "string" ? body.error : undefined;
  if (!code) return body;
  const out: Record<string, unknown> = { ...body };
  const id = phoneIdOf(context.pathname);
  const retry = Number(context.retryAfter);
  if (!has(out, "retry_after") && Number.isFinite(retry) && retry > 0) out.retry_after = retry;
  if (out.ran === "unknown" && id) ranUnknown(out, id, code, context.headers);
  if (Object.hasOwn(HELPERS, code)) HELPERS[code]!(out, id, context);
  if (isErrorCode(code) && !has(out, "docs")) out.docs = errorDocsUrl(context.baseUrl, code);
  // A bad request may be a wrong idea of the route: GET /v1 explains each one.
  if (INDEX_CODES.has(code) && !has(out, "index")) out.index = "/v1";
  const caller = callerOf(context.headers);
  if (caller !== "cli" && caller !== "browser" && !has(out, "use_cli")) {
    out.use_cli = useCli(caller, context.baseUrl, /\/adb(\/upload)?$/.test(context.pathname) || code === "upload_too_large"
      ? `install ${id ?? "<phone>"} app.apk` : "login");
  }
  return out;
}

const INDEX_CODES = new Set(["invalid_input", "method_not_allowed"]);

/** A lost adb reply: the command may have run. A plain retry could tap or type twice. */
function ranUnknown(out: Record<string, unknown>, id: string, code: string, headers: Headers) {
  if (IDEMPOTENCY_KEY.test(headers.get("idempotency-key") ?? "")) {
    // The runner keeps the first result per key for 10 minutes, so the same key does not run it again.
    out.fix ??= { same_request: true, same_idempotency_key: true };
    out.max_retries ??= 2;
    out.hint ??= "Retry with the same Idempotency-Key: the phone replays the first result and does not run the command again. After a phone restart the key is gone, so check the screen first.";
  } else Object.assign(out, { ...checkScreenFirst(id, false), ...out });
  if (out.retry_after === undefined && code === "request_failed") out.retry_after = 3;
}

/** The help for each code. A code with no entry gets only docs and use_cli. */
const HELPERS: Record<string, Helper> = {
  unauthorized(out, _id, { headers }) {
    const sent = /^Bearer\s+\S/i.test(headers.get("authorization") ?? "")
      || /(^|;\s*)(__Host-)?emuly_session=/.test(headers.get("cookie") ?? "");
    // A bad, revoked or expired key all look the same, on purpose: say nothing about other keys.
    out.reason ??= sent ? "invalid_credentials" : "missing_credentials";
    out.message ??= sent
      ? "This key or session is not valid any more. Sign in again with the device sign-in. Sign-in details: /llms.txt."
      : "No key was sent. Send Authorization: Bearer <key>, or sign in with the device sign-in. Sign-in details: /llms.txt.";
    out.fix ??= { method: "POST", path: "/v1/agent/device" };
    out.needs_user ??= true;
  },
  not_found(out, id, { pathname }) {
    // The runner's text for an unknown install id (phone/runner/apps.mjs). It drops finished installs when it
    // starts, and 24 h after they end, so the install may have worked.
    if (id && out.message === "Installation not found." && /\/app-installs\/[^/]/.test(pathname)) {
      out.fix ??= { method: "GET", path: `${phonePath(id)}/app-installs` };
      out.hint ??= `A phone restart or a runner update clears finished installs, and each one is cleared after 24 hours. If the list (fix) does not have this id, check GET ${phonePath(id)}/apps before you install again: the app may already be there.`;
      return;
    }
    // Same reply for a deleted phone, a wrong id and another user's phone. The one replaced field:
    // the generic message becomes one with the id, which the caller sent, so it leaks nothing.
    if (!id || out.message !== "Phone not found.") return;
    out.message = `No phone ${id} on this account. List your phones and use one of their ids.`;
    out.fix ??= { method: "GET", path: "/v1/phones" };
  },
  runner_update_required(out, id) {
    if (!id) return;
    out.fix ??= { method: "POST", path: `${phonePath(id)}/apps/update`, repeat_until: { status: "ready" }, every_s: 3, max_tries: 20 };
    out.if_fix_fails ??= { method: "POST", path: `${phonePath(id)}/stop`, then: waitStopped(id) };
  },
  limit_reached(out) {
    out.needs_user ??= true;
    out.fix ??= { method: "GET", path: "/v1/phones" };
    out.hint ??= "List the phones and reuse one. Ask the user before you delete a phone.";
  },
  phone_conflict(out, id) {
    // A phone in the wrong state for this step: read its state, then do the step that fits it.
    if (id && (out.reason === "state" || out.reason === "unconfirmed")) out.fix ??= { method: "GET", path: phonePath(id) };
    else if (out.reason === "unconfirmed") out.fix ??= { method: "GET", path: "/v1/phones" };
  },
  busy(out) {
    out.max_retries ??= 3;
    out.fix ??= { same_request: true };
  },
  timeout(out) {
    if (out.ran === "unknown") return;
    out.max_retries ??= 2;
    out.fix ??= { same_request: true };
  },
  rate_limited(out) {
    // The account limit on installs (lib/phone/app-admission.ts). Each phone holds one slot, and a phone with a
    // slot is not refused, so both installs are on other phones. Reading a finished install there frees its slot.
    if (typeof out.message === "string" && out.message.startsWith("Two installations are already active.")) {
      out.fix ??= { method: "GET", path: "/v1/phones" };
      out.hint ??= "Two other phones on this account have an active install. List the phones (fix), then read GET /v1/phones/{id}/app-installs on each other running phone. Wait for one install to end, or cancel one only if you started it or the user agrees. Then send this install again.";
      return;
    }
    out.hint ??= "Wait retry_after seconds. To wait for a phone, use GET /v1/phones/{id}?wait_for=ready instead of starting it again.";
  },
  not_installed(out, id) {
    if (id) out.fix ??= { method: "GET", path: `${phonePath(id)}/apps` };
    out.hint ??= "List the installed apps and use a packageId from the list, or install the app first.";
  },
  operation_active(out, id, { pathname }) {
    // One install and one file fetch at a time: read the active one, then wait for it or cancel it.
    const jobs = /\/file-fetches(\/|$)/.test(pathname) ? "file-fetches" : "app-installs";
    const active = out.active as { id?: unknown; stage?: unknown; canCancel?: unknown } | undefined;
    if (id && jobs === "app-installs" && typeof active?.id === "string") activeInstallHelp(out, `${phonePath(id)}/app-installs/${active.id}`, active);
    if (id) out.fix ??= { method: "GET", path: `${phonePath(id)}/${jobs}` };
  },
  offset_conflict(out, id, { pathname }) {
    const job = /\/app-installs\/([^/]+)/.exec(pathname)?.[1];
    if (id && job) out.fix ??= { method: "GET", path: `${phonePath(id)}/app-installs/${job}` };
    out.hint ??= "Read bytesReceived from the installation, then send the next chunk from that offset.";
  },
  storage_full(out, id) {
    // A create checks the codespace disk before there is a job, so this error reply needs the help too.
    if (CODESPACE_DISK.test(String(out.message))) Object.assign(out, { ...codespaceDiskHelp(id), ...out });
  },
  adb_busy: retrySame,
  recording_busy(out, id) {
    if (id) out.fix ??= { method: "GET", path: `${phonePath(id)}/recording/status` };
    out.hint ??= "A recording runs. Stop it with POST recording/stop if you started it. Do not stop a recording that the user started.";
  },
  dest_exists(out) {
    out.hint ??= "Choose another dest, or send the same request with \"overwrite\": true only if the old file can go.";
  },
  ffmpeg_missing: restartPhone,
  tools_unavailable: restartPhone,
  isolation_unavailable: restartPhone,
  request_failed(out) {
    out.report ??= ISSUE_URL;
    if (out.ran === "unknown") return;
    if (!has(out, "retry_after")) out.retry_after = 3;
    out.max_retries ??= 1;
  },
};

/** The exact wait and cancel calls for the install that blocks a new one. */
function activeInstallHelp(out: Record<string, unknown>, path: string, active: { stage?: unknown; canCancel?: unknown }) {
  // An upload moves only when its owner sends chunks, so a wait alone can last until the upload expires.
  // So an upload gets one read, not a repeated wait.
  out.fix ??= active.stage === "uploading" ? { method: "GET", path }
    : { method: "GET", path, repeat_until: { stage: INSTALL_END }, every_s: 5, max_tries: 120 };
  if (active.canCancel === true) out.cancel ??= { method: "POST", path: `${path}/cancel` };
  const wait = active.stage === "uploading"
    ? "This upload waits for its chunks. If it is yours, send the rest from active.bytesReceived, or call complete if bytesReceived equals totalBytes. If bytesReceived does not grow, waiting does not help."
    : "Wait for this install to end (fix), then send your request again.";
  out.hint ??= active.canCancel === true ? `${wait} Cancel it (cancel) only if you started it or the user agrees.` : `${wait} It cannot be cancelled now.`;
}

/** The phone setup is missing a tool. A new start runs the setup again, and the setup installs it. */
function restartPhone(out: Record<string, unknown>, id: string | undefined) {
  if (!id) return;
  out.fix ??= { method: "POST", path: `${phonePath(id)}/stop`, then: { ...waitStopped(id), then: startThenWait(id) } };
}
function retrySame(out: Record<string, unknown>) {
  out.max_retries ??= 2;
  out.fix ??= { same_request: true };
}

const INSTALL_END = ["succeeded", "failed", "cancelled", "expired", "interrupted"];
/** Job states whose code tells the agent what went wrong. */
const FAILED_JOB = new Set(["failed", "interrupted", "cancelled"]);
/** Bodies that hold install or file fetch jobs. Success replies stay unread on every other route. */
const JOB_ROUTE = /^\/v1\/phones\/[^/]+\/(app-installs|file-fetches)(\/|$)/;

/** How to send a local APK: the CLI from the skill's path, or the API without it. */
const uploadApk = (id: string | undefined, caller: Caller) =>
  `Download the APK file, then upload it: node ${cliPath(caller)} install ${id ?? "<phone>"} app.apk (without the CLI: POST ${id ? phonePath(id) : "/v1/phones/<phone>"}/app-installs with "source": "upload")`;
/** runner apps.mjs `space()`: the codespace disk is low, not Android's storage. */
const CODESPACE_DISK = /free disk space/;
/** Uninstalling apps does not give space back to the codespace disk, so never ask the user for that. */
const codespaceDiskHelp = (id: string | undefined): Record<string, unknown> => ({
  hint: "The codespace disk is too low. Do not uninstall apps: that does not free this disk. An install from a link needs 2 GB free, an upload needs 1 GB plus the APK size, so upload the APK if you sent a link. If that fails too, read the phone (fix), tell the user, and offer to make a new phone. Ask before you delete the old one.",
  ...(id ? { fix: { method: "GET", path: phonePath(id) } } : {}),
});
/** The runner matches a key with finished installs too: the same key gives back the old job, or key_conflict. */
const NEW_KEY = " Each new install needs a new key.";
const SETUP_AGAIN = "Follow fix: stop the phone, then start it. The setup installs the missing tools. Then install again.";
const CHECK_APPS = "List the apps (fix). Install again only if the app or the new version is not there.";
/** The next step for each code a failed install can have. `{upload}` becomes the upload step (uploadApk). */
const INSTALL_NEXT: Record<string, string> = {
  web_page: "Do not send this link again. {upload}, or send the direct link of the APK file. If it was a direct link, it may be expired or need a login: get a new link.",
  download_failed: "Check that the link is a direct HTTPS link to the APK, then try once more. If it fails again: {upload}.",
  empty_apk: "The link gave no data. {upload}, or use another link.",
  encoded_download: "{upload}, or use a link that sends the file uncompressed.",
  redirect_limit: "Use the final link of the APK file. Or: {upload}.",
  invalid_url: "The link redirects to an address that is not plain HTTPS on port 443. {upload}.",
  private_url: "The phone cannot download from a private address. {upload}.",
  transfer_timeout: "Start the install again once. For a slow link: {upload}.",
  digest_mismatch: "Compute the SHA-256 of the APK again, then start a new install and send the whole file.",
  too_large: "Build or download a smaller APK, for example for one processor type (x86_64).",
  storage_full: "Android's storage is full. List the apps (GET the phone's /apps) and ask the user which ones to uninstall. Then install again.",
  invalid_apk: "Check that the file is a signed APK, not a web page, an AAB or a split set. Build or download it again, then install the new file.",
  split_apk: "Get a universal APK. Or install all the parts together with adb install-multiple.",
  unsupported_abi: "Get a universal or x86_64 APK, then install that file.",
  unsupported_sdk: "Get an APK build that supports this phone's Android version, then install that file.",
  signature_mismatch: "Use an APK with the same signing key. Or ask the user before you uninstall the old app: its data goes too.",
  version_downgrade: "Install again with allowDowngrade: true to keep the data, or use a newer APK.",
  install_failed: "Check the APK file, then try once more. If it fails again, tell the user what message says.",
  verification_failed: CHECK_APPS,
  uncertain_outcome: CHECK_APPS,
  tools_unavailable: SETUP_AGAIN,
  isolation_unavailable: SETUP_AGAIN,
  cancelled: "Start the install again only if you or the user still want it.",
};

/** The code that fits an install which ended with a stage and no code (the runner gives none on a cancel or a restart). */
const STAGE_CODE: Record<string, string> = { cancelled: "cancelled", interrupted: "uncertain_outcome" };

/** The next step of a failed install: `hint`, and `fix` when one call is the step. */
function installNext(code: string, id: string | undefined, message: unknown, caller: Caller): Record<string, unknown> {
  if (!Object.hasOwn(INSTALL_NEXT, code)) return {};
  if (code === "storage_full" && CODESPACE_DISK.test(String(message))) return codespaceDiskHelp(id);
  const out: Record<string, unknown> = { hint: INSTALL_NEXT[code]!.replace("{upload}", () => uploadApk(id, caller)) + NEW_KEY };
  if (id && INSTALL_NEXT[code] === CHECK_APPS) out.fix = { method: "GET", path: `${phonePath(id)}/apps` };
  if (INSTALL_NEXT[code] === SETUP_AGAIN) restartPhone(out, id);
  return out;
}

/**
 * Adds `docs` to each failed install or file fetch job, and the next step to each failed install.
 * Those replies are 200s, so `addAgentHelp` never sees their `errorCode` (installs) or `error_code`
 * (file fetches). The new `hint` replaces the runner's "call complete" hint for a cached APK, which is
 * wrong after a failure. The dashboard refuses a hint over 512 characters (parseAppInstall). Pure.
 */
export function addJobHelp(body: Record<string, unknown>, baseUrl: string, pathname: string, caller: Caller = "other"): Record<string, unknown> {
  const id = phoneIdOf(pathname);
  const install = /\/app-installs(\/|$)/.test(pathname);
  const one = (job: unknown) => {
    if (!job || typeof job !== "object") return job;
    const record = job as Record<string, unknown>;
    const stage = String(record.stage);
    // No code and no docs section: the stage says it all.
    if (install && stage === "expired") return { ...record, hint: "This install ended before Android installed the APK. Start a new install with a new key." };
    const code = record.errorCode ?? record.error_code ?? (install ? STAGE_CODE[stage] : undefined);
    if (typeof code !== "string" || !isErrorCode(code) || !FAILED_JOB.has(stage) || has(record, "docs")) return job;
    return { ...record, ...(install ? installNext(code, id, record.message, caller) : {}), docs: errorDocsUrl(baseUrl, code) };
  };
  for (const list of ["operations", "fetches"]) {
    if (Array.isArray(body[list])) return { ...body, [list]: (body[list] as unknown[]).map(one) };
  }
  return one(body) as Record<string, unknown>;
}

/** Error bodies larger than this are passed through unchanged: they are not ours to rewrite. */
export const HELP_BODY_LIMIT = 16 * 1024;

/**
 * Returns `response` with help added, or `response` itself when it is not a JSON error.
 * Status and headers stay the same, except Content-Length, which the new body sets.
 */
export async function withAgentHelp(response: Response, request: Request, baseUrl: string): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const job = response.status < 300 && JOB_ROUTE.test(pathname);
  if ((response.status < 400 && !job) || !(response.headers.get("content-type") ?? "").includes("application/json") || !response.body) return response;
  if (Number(response.headers.get("content-length") ?? 0) > HELP_BODY_LIMIT) return response;
  let body: unknown;
  try {
    const text = await response.clone().text();
    if (text.length > HELP_BODY_LIMIT) return response;
    body = JSON.parse(text);
  } catch { return response; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return response;
  const helped = job ? addJobHelp(body as Record<string, unknown>, baseUrl, pathname, callerOf(request.headers)) : addAgentHelp(body as Record<string, unknown>, {
    status: response.status, pathname, headers: request.headers, baseUrl,
    retryAfter: response.headers.get("retry-after"),
  });
  if (helped === body) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(helped), { status: response.status, statusText: response.statusText, headers });
}
