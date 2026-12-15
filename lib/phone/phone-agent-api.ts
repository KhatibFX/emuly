import { parsePhoneError } from "./phone-response.ts";
import "server-only";
import { bootNoteView } from "./boot-finish.ts";
import { visibleStorageState } from "./storage-state.ts";
import { NO_STORE, InputError, bad, errorResponse, inputReply, json, withField } from "../http.ts";
import { INLINE_MAX, TALKBACK_ACTIONS, TALKBACK_RATE, talkbackRatePercent } from "../../phone/runner/contracts.mjs";
import { idleStopAt } from "./idle-stop.ts";
import { crossOrigin } from "../auth/origin.ts";
import { CoordinationBusyError } from "../data/coordination.ts";
import {
  ADB_FILES_MAX, IDEMPOTENCY_KEY, ADB_UPLOAD_MAX_BYTES, AdbError, adbArguments, adbResult, adbTimeout, isDownload, isScreencap,
} from "./phone-adb-contract.ts";
import { PhoneInputError, type createPhoneService } from "./phone-mutations.ts";
import { phoneInputReply } from "./phone-errors.ts";
import { readAgentNote } from "./agent-note.ts";
import { RunnerTimeoutError } from "./runner-errors.ts";
import { agentDeviceBaseUrl, agentDeviceInfo, agentDeviceSession, agentDeviceUnavailable } from "./agent-device.ts";
import type { Phone } from "./phones.ts";
import type { RecordingAction } from "./phone-link.ts";
import { notesVtt, spokenSrt, type RecordingNote } from "./recording-notes.ts";
import { runnerUpdateMessage } from "./phone-response.ts";
import { bootProgress } from "./boot-progress.ts";
import { browserUrl, openPhone, tellUser } from "./open-phone.ts";
import { checkScreenFirst } from "../agent-help.ts";
import { noteAdbArgs } from "../agent-hints.ts";
import { phoneNotReady } from "./phone-not-ready.ts";
import { writableSystemView } from "./phone-system-api.ts";
import { NOT_HEADING_TO_READY, phoneStage, type PhoneFacts, type PhoneStage } from "./phone-stage.ts";

type Identity = { id: number; login?: string; authKind?: "session" | "agent"; agentKeyId?: number };
type PhoneView = Pick<Phone, "id" | "name" | "state" | "android_state" | "idle_timeout_min"> & Partial<Pick<Phone, "codespace_name" | "last_activity_at" | "android_started_at" | "last_started_at" | "keeping" | "state_detail" | "setup_failed" | "created_at" | "android_ready_at" | "boot_note">> & { device_preset?: string; play_store?: number; location?: string | null; writable_system?: number; writable_system_at?: string | null; image_version?: number | null; disk_free_mb?: number | null; disk_total_mb?: number | null; disk_checked_at?: string | null };
// status, mark and notes are frequent and change nothing outside the recording: no Activity line.
const QUIET_RECORDING_ACTIONS = new Set<RecordingAction>(["status", "mark", "notes"]);
const RECORDING_LABELS: Record<Exclude<RecordingAction, "status" | "mark" | "notes">, string> = {
  start: "Started a screen recording", stop: "Stopped the screen recording", discard: "Discarded the screen recording",
  file: "Downloaded the screen recording", grid: "Made a frame grid of the recording" };
type AgentCall = { userId: number; phoneId: string; agentKeyId: number; label: string; command: string; note: string | null };
type AdbCall = { userId: number; phoneId: string; args: string[]; agentKeyId?: number; exitCode: number; note?: string | null };

const WAIT_STATES = new Set(["stopped", "running", "ready"]);

/** The runner's error in the API shape, or undefined when the body is not an error. */
function runnerFailure(value: unknown) {
  try { return parsePhoneError(value); } catch { return undefined; }
}

/**
 * Did the phone reach `target`, or did it fail on the way? A ready wait fails at once while the
 * phone stops or a keep runs: Android cannot become ready without a new start after that.
 * A stopped wait is not done while a keep runs: the keep is about to start the codespace.
 */
/**
 * Why a cap: a long wait holds a server function open while nothing happens. One `wait_for` request holds
 * at most WAIT_HOLD_S, then answers timed_out with retry_after, and the agent calls again after that pause.
 * timeout_s still takes 1..120, so old callers keep working.
 */
export const WAIT_HOLD_S = 25;
/** After a timed-out wait: call again after this many seconds. */
export const WAIT_RETRY_S = 5;

export function waitResult(stored: PhoneFacts, target: string): { done: boolean; failed: boolean } {
  const done = target === "stopped" ? stored.state === "stopped" && phoneStage(stored) !== "keeping"
    : target === "running" ? stored.state === "running"
    : stored.state === "running" && stored.android_state === "ready";
  const failed = !done && (stored.state === "error" || stored.state === "deleted"
    || (target === "ready" && stored.state === "running" && stored.android_state === "failed")
    || (target === "ready" && NOT_HEADING_TO_READY.has(phoneStage(stored)))
    || (target !== "stopped" && stored.state === "stopped"));
  return { done, failed };
}

function notReady(id: string, stored: PhoneFacts) {
  const { body, headers } = phoneNotReady(id, stored);
  return json(body, 409, headers);
}

/**
 * adbArguments and adbTimeout come from the runner contract and throw a bare AdbError.
 * This names the field that failed, so the agent knows which key to fix.
 */
function adbInput(args: unknown, timeout: unknown, fileCount: number) {
  const parsed = withField("args", () => adbArguments(args, fileCount), AdbError);
  return { args: parsed, timeout_s: withField("timeout_s", () => adbTimeout(timeout, parsed), AdbError) };
}
class InlineLimitError extends Error {}
const inlineLimitBody = (id: string) => ({ error: "upload_too_large", limit_bytes: ADB_INLINE_MAX_BYTES,
  message: `This route takes at most ${ADB_INLINE_MAX_BYTES / (1024 * 1024)} MB of files. For files up to ${DIRECT_PUT_MAX_BYTES / (1024 * 1024)} MB in total, `
    + `POST /v1/phones/${id}/adb/upload with JSON {args, timeout_s, files: [{name, size, sha256}]}, then PUT the file bytes to the returned url. `
    + `For a larger APK, POST /v1/phones/${id}/app-installs?direct=1 and send 4 MiB chunks.` });
/**
 * GitHub's port proxy (app.github.dev) refuses a body over 16 MiB with an HTML 413 before the runner sees it
 * (measured 6 Dec 2026: 16 MiB passes, 17 MiB fails). The /adb/upload PUT is one body, so it holds at most this.
 */
export const DIRECT_PUT_MAX_BYTES = 16 * 1024 * 1024;

async function readJson(request: Request, limit: number): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) bad(415, "Expected JSON.");
  if (Number(request.headers.get("content-length")) > limit) bad(413, "Request too large.");
  const reader = request.body?.getReader();
  if (!reader) bad(400, "Request body required.");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); bad(413, "Request too large."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { bad(400, "Invalid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) bad(400, "Expected a JSON object.");
  return value as Record<string, unknown>;
}

type UploadedFile = { name: string; bytes: Buffer };

/**
 * Vercel refuses a function request body over 4.5 MB before this code runs, with an HTML page.
 * So the multipart route takes at most 4 MB, and larger files use `POST /v1/phones/<id>/adb/upload`.
 */
export const ADB_INLINE_MAX_BYTES = INLINE_MAX;
const FILE_COMMANDS = new Set(["install", "install-multiple", "push"]);
export type UploadTicket = { url: string; ticket: string; exp: number };

/** Multipart adb carries `args` plus file0, file1, … . The client never names a runner path. */
async function readAdbMultipart(request: Request): Promise<{ args: unknown; timeout?: number; files: UploadedFile[] }> {
  if (Number(request.headers.get("content-length")) > ADB_INLINE_MAX_BYTES) {
    throw new InlineLimitError();
  }
  let form: FormData;
  try { form = await request.formData(); }
  catch { bad(400, "Send multipart/form-data with args and file0, file1, …"); }
  const rawArgs = form.get("args");
  if (typeof rawArgs !== "string") bad(400, "The args field must be a JSON array of strings.", { field: "args" });
  let args: unknown;
  try { args = JSON.parse(rawArgs); }
  catch { bad(400, "The args field must be valid JSON.", { field: "args" }); }
  const rawTimeout = form.get("timeout_s");
  let timeout: number | undefined;
  if (rawTimeout !== null) {
    if (typeof rawTimeout !== "string" || !/^\d+$/.test(rawTimeout)) bad(400, "timeout_s must be a whole number.", { field: "timeout_s" });
    timeout = Number(rawTimeout);
  }
  const files: UploadedFile[] = [];
  let total = 0;
  for (const [key, value] of form.entries()) {
    if (key === "args" || key === "timeout_s") continue;
    const match = /^file(0|[1-9]\d*)$/.exec(key);
    if (!match || typeof value === "string" || typeof value.arrayBuffer !== "function") {
      bad(400, "Attach files as file0, file1, … and nothing else.");
    }
    const index = Number(match[1]);
    if (index !== files.length) bad(400, "Attach file0, file1, … without gaps.");
    if (files.length >= ADB_FILES_MAX) bad(400, `Attach at most ${ADB_FILES_MAX} files.`);
    const bytes = Buffer.from(await value.arrayBuffer());
    total += bytes.length;
    if (total > ADB_INLINE_MAX_BYTES) throw new InlineLimitError();
    files.push({ name: value.name || `file${index}`, bytes });
  }
  return { args, timeout, files };
}

/** The stage that each change ends at. */
const CHANGE_TARGET = { start: "ready", stop: "stopped" } as const satisfies Record<"start" | "stop", PhoneStage>;
const changeWait = (id: string, operation: "start" | "stop") =>
  `/v1/phones/${encodeURIComponent(id)}?wait_for=${CHANGE_TARGET[operation]}&timeout_s=60`;

/** Pure: the 200 body when the phone is already at the change's target stage, else null. */
export function alreadyThere(id: string, operation: "start" | "stop", stage: PhoneStage) {
  if (stage !== CHANGE_TARGET[operation]) return null;
  return { id, status: stage, wait: changeWait(id, operation),
    message: operation === "start" ? "The phone is already ready. Nothing changed." : "The phone is already stopped. Nothing changed." };
}

/** Pure: the 202 body for a change that Emuly accepted. */
function changeAccepted(id: string, operation: "start" | "stop") {
  const wait = changeWait(id, operation);
  return { id, status: operation === "start" ? "starting" : "stopping", wait,
    message: operation === "start"
      ? `Start accepted. GET ${wait} answers when Android is ready, or after 60 s. Repeat it until done is true.`
      : `Stop accepted. Android saves its state, then GitHub stops the codespace. GET ${wait} answers when the phone is stopped, or after 60 s.` };
}

/** The agent-facing phone routes: list/read plus lifecycle and adb. Both auth kinds may use them. */
/** Grid options from the query. The runner checks the ranges and names them in a 400. */
function gridQuery(query: URLSearchParams) {
  const body: Record<string, unknown> = {};
  for (const name of ["fps", "cols", "width", "count", "page"]) {
    const value = query.get(name);
    if (value === null || value === "") continue;
    if (!/^\d{1,5}(\.\d{1,3})?$/.test(value)) throw new InputError(400, `${name} must be a number.`, { field: name });
    body[name] = value;
  }
  return body;
}

export function createPhoneAgentApi({ user, phones, phone, service, adb, uploadTicket, agentDevice, recording, screenshot, ui, talkback, baseUrl, log, action, update, skillUpdate, networkHint, waitStepMs = 1_000, waitHoldS = WAIT_HOLD_S }: {
  user: () => Promise<Identity | null>;
  phones: (userId: number) => Promise<PhoneView[]>;
  phone: (userId: number, id: string) => Promise<PhoneView | undefined>;
  service: Pick<ReturnType<typeof createPhoneService>, "start" | "stop"> & Partial<Pick<ReturnType<typeof createPhoneService>, "requestStop">>;
  adb: (userId: number, id: string, input: { args: string[]; timeout_s: number; binary?: boolean;
    files?: { name: string; bytes: Uint8Array }[]; key?: string }, codespaceName?: string) => Promise<Response>;
  /** A signed ticket for a direct upload to the phone, or undefined when the direct port is not available. */
  uploadTicket?: (userId: number, id: string, input: { args: string[]; timeout_s: number; files: { name: string; size: number; sha256: string }[] }) => Promise<UploadTicket | undefined>;
  agentDevice: (userId: number, id: string, codespaceName?: string) => Promise<unknown>;
  /** Screen recording on the runner. Optional so tests and older wiring need not supply it. */
  recording?: (userId: number, id: string, action: RecordingAction, body?: Record<string, unknown>, codespaceName?: string) => Promise<Response>;
  /** A PNG screenshot from the runner. scale (0.1 to 1) makes it smaller. Optional like recording. */
  screenshot?: (userId: number, id: string, scale?: number, codespaceName?: string) => Promise<Response>;
  /** The UI tree as JSON from the runner (phone/runner/ui-tree.mjs). all: every node. Optional like recording. */
  ui?: (userId: number, id: string, all: boolean, codespaceName?: string) => Promise<Response>;
  /** One TalkBack step on the runner (phone/runner/talkback.mjs). Optional like recording. */
  talkback?: (userId: number, id: string, body: Record<string, unknown>, codespaceName?: string) => Promise<Response>;
  baseUrl: () => string;
  log?: (call: AdbCall) => void | Promise<void>;
  /** An activity row for an agent call that is not adb, such as a screenshot. Agent keys only. */
  action?: (call: AgentCall) => void | Promise<void>;
  /** Self-host only: a once-per-version "newer Emuly on GitHub" hint for the agent. */
  update?: () => Promise<unknown>;
  /** Hosted and self-host: a "newer skill on this server" hint, from the request headers. Null when current. */
  skillUpdate?: (request?: Request) => unknown;
  /** A hint when this user's browser saw its network refuse the direct video path. Null when none. */
  networkHint?: (userId: number) => Promise<unknown>;
  /** The wait between reads of a `wait_for` request. Tests make it short. */
  waitStepMs?: number;
  /** The longest hold of one `wait_for` request, in seconds. Tests make it short. */
  waitHoldS?: number;
}) {
  const view = (stored: PhoneView) => ({
    id: stored.id, name: stored.name, state: stored.state, android_state: stored.android_state,
    idle_timeout_min: stored.idle_timeout_min, idle_stop_at: idleStopAt(stored), device_preset: stored.device_preset ?? "generic",
    play_store: stored.play_store === 1,
    location: stored.location ?? null, boot: bootProgress(stored, Date.now()),
    browser_url: browserUrl(baseUrl(), stored.id),
    // Only while -writable-system is on: the flag and its warnings. Absent when off.
    ...writableSystemView(stored),
    // Only after a boot where Android restarted for an empty home screen (phone/scripts/boot.sh explains the race).
    ...bootNoteView(stored.boot_note),
    // Only when EMULY_STORAGE_NOTICE=on and fresh values show low disk (docs/phone-image-versioning.md).
    ...storageView(stored),
  });
  const storageView = (stored: PhoneView) => {
    const state = stored.state === "running" ? visibleStorageState(stored, Date.now()) : { kind: "none" as const };
    return state.kind === "none" ? {} : { storage: { state: state.kind, free_gb: state.freeGb, total_gb: state.totalGb } };
  };
  const record = async (identity: Identity, id: string, args: string[], exitCode: number, note: string | null) => {
    try { await log?.({ userId: identity.id, phoneId: id, args, agentKeyId: identity.agentKeyId, exitCode, note }); } catch {}
  };
  const act = async (identity: Identity, id: string, label: string, command: string, request: Request) => {
    if (identity.agentKeyId === undefined) return;
    try { await action?.({ userId: identity.id, phoneId: id, agentKeyId: identity.agentKeyId, label, command, note: readAgentNote(request) }); } catch {}
  };
  const fail = (identity: Identity, error: unknown, fallback: string) => {
    if (error instanceof CoordinationBusyError) return json({ error: "busy", message: "Another request for this phone is still running. Retry in a few seconds." }, 409, { "Retry-After": "5" });
    // A slow phone (often just after boot) is not a broken one: say so, and say when to retry.
    if (error instanceof RunnerTimeoutError) return json({ error: "timeout", message: `${error.message} Retry in ${error.retryAfter} s.`,
      retry_after: error.retryAfter }, 504, { "Retry-After": String(error.retryAfter) });
    if (error instanceof PhoneInputError) { const reply = phoneInputReply(error); return json(reply.body, reply.status, reply.headers); }
    if (error instanceof AdbError) return json({ error: "invalid_input", message: error.message }, 400);
    if (error instanceof InputError) return inputReply(error);
    return errorResponse(error, identity.login, fallback);
  };
  async function change(request: Request, id: string, operation: "start" | "stop") {
    const identity = await user();
    if (!identity) return json({ error: "unauthorized" }, 401);
    if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
    try {
      // A phone already at the target stage needs no GitHub call: say so with 200, not a 202 that promises a change.
      const stored = await phone(identity.id, id);
      const done = stored ? alreadyThere(id, operation, phoneStage(stored)) : null;
      // A start reply shows how to open the phone, so an agent with no skill still offers it.
      // tell_user goes first: agents often cut long replies, and the end gets lost.
      const open = operation === "start" ? { open_phone: openPhone(baseUrl(), id) } : {};
      const tell = operation === "start" ? { tell_user: tellUser(baseUrl(), id) } : {};
      if (done) return json({ ...tell, ...done, ...open });
      if (operation === "stop") await (service.requestStop ?? service.stop)(identity.id, id);
      // A dashboard session is a person; an agent key is not (phones.home_repair).
      else await service.start(identity.id, id, identity.authKind === "session");
      return json({ ...tell, ...changeAccepted(id, operation), ...open }, 202);
    } catch (error) {
      return fail(identity, error, `The ${operation} request could not be confirmed. Check the phone before retrying.`);
    }
  }
  return {
    async list(request?: Request) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      try {
        const [list, hint, network] = await Promise.all([phones(identity.id), update?.().catch(() => null),
          networkHint?.(identity.id).catch(() => null)]);
        const skill = skillUpdate?.(request);
        return json({ phones: list.map(view), ...(hint ? { update: hint } : {}), ...(skill ? { skill_update: skill } : {}),
          ...(network ? { network_hint: network } : {}) });
      }
      catch { return json({ error: "request_failed", message: "The phone list could not be loaded." }, 502); }
    },
    /**
     * `?wait_for=stopped|running|ready&timeout_s=1..120` holds the request until the phone reaches
     * that state, fails, or the time ends. One request replaces a loop of polls.
     */
    async read(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      const params = new URL(request.url).searchParams;
      const waitFor = params.get("wait_for");
      if (waitFor !== null && !WAIT_STATES.has(waitFor)) {
        return json({ error: "invalid_input", message: "wait_for is stopped, running or ready.", field: "wait_for", allowed: ["stopped", "running", "ready"] }, 400);
      }
      const timeoutRaw = params.get("timeout_s") ?? "60";
      if (!/^\d{1,3}$/.test(timeoutRaw) || Number(timeoutRaw) < 1 || Number(timeoutRaw) > 120) {
        return json({ error: "invalid_input", message: "timeout_s is a whole number from 1 to 120.", field: "timeout_s", allowed: { min: 1, max: 120 } }, 400);
      }
      const deadline = Date.now() + Math.min(Number(timeoutRaw), waitHoldS) * 1000;
      try {
        for (;;) {
          const stored = await phone(identity.id, id);
          if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
          const one = { ...view(stored), open_phone: openPhone(baseUrl(), stored.id) };
          if (waitFor === null) return json(one);
          const result = waitResult(stored, waitFor);
          if (result.done || result.failed || Date.now() >= deadline || request.signal.aborted) {
            // The ready reply is when the agent tells the user, so it repeats tell_user first.
            const tell = waitFor === "ready" && result.done ? { tell_user: tellUser(baseUrl(), stored.id) } : {};
            const timedOut = !result.done && !result.failed;
            // Why top-level `done`: the start and create replies say "repeat until done is true", so the field sits where
            // an agent looks first. wait.done stays for older clients.
            return json({ ...tell, ...one, done: result.done, wait: { for: waitFor, ...result, timed_out: timedOut, ...(timedOut ? { retry_after: WAIT_RETRY_S } : {}) } },
              200, timedOut ? { "Retry-After": String(WAIT_RETRY_S) } : undefined);
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(waitStepMs, Math.max(0, deadline - Date.now()))));
        }
      } catch { return json({ error: "request_failed", message: "The phone could not be loaded." }, 502); }
    },
    start: (request: Request, id: string) => change(request, id, "start"),
    stop: (request: Request, id: string) => change(request, id, "stop"),
    async agentDevice(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      try {
        const stored = await phone(identity.id, id);
        if (!stored || stored.state !== "running" || stored.android_state !== "ready") return agentDeviceUnavailable();
        const info = agentDeviceInfo(await agentDevice(identity.id, id, stored.codespace_name));
        if (!info) return agentDeviceUnavailable();
        // The token is relayed to the caller and never logged here or by the runner.
        return Response.json({ base_url: agentDeviceBaseUrl(baseUrl(), id), token: info.token, version: info.version,
          session: agentDeviceSession(id) }, { headers: { "Cache-Control": "no-store" } });
      } catch { return agentDeviceUnavailable(); }
    },
    /**
     * Screen recording: POST start ({quality?, max_s?}), POST stop, GET status, GET file (MP4), POST discard,
     * POST mark ({text}) and GET notes (?format=vtt for WebVTT, ?format=srt for TalkBack speech subtitles).
     * The runner muxes the H.264 stream the viewers already get, so a recording starts no second encoder.
     */
    async recording(request: Request, id: string, action: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      const methods: Record<string, { method: string; action: RecordingAction }> = {
        start: { method: "POST", action: "start" }, stop: { method: "POST", action: "stop" },
        discard: { method: "POST", action: "discard" }, status: { method: "GET", action: "status" },
        file: { method: "GET", action: "file" }, grid: { method: "GET", action: "grid" },
        mark: { method: "POST", action: "mark" }, notes: { method: "GET", action: "notes" } };
      // file?format=grid is the same as grid.
      const query = new URL(request.url).searchParams;
      const named = action === "file" && query.get("format") === "grid" ? "grid" : action;
      const route = Object.hasOwn(methods, named) ? methods[named] : undefined;
      if (!route) return json({ error: "not_found", message: "Use recording/start, recording/stop, recording/status, recording/file, recording/grid, recording/mark, recording/notes or recording/discard." }, 404);
      if (route.method !== request.method) return json({ error: "method_not_allowed", message: `Use ${route.method} for recording/${action}.` }, 405, { Allow: route.method });
      if (!recording) return json({ error: "not_available", message: "Recording is not available on this server." }, 503);
      try {
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || (action === "start" && stored.android_state !== "ready")) {
          return notReady(id, stored);
        }
        let body: Record<string, unknown> | undefined;
        if (route.action === "start") {
          const raw = request.headers.get("content-length") === "0" || !request.body ? {} : await readJson(request, 4 * 1024);
          body = {};
          if (raw.quality !== undefined) body.quality = raw.quality;
          if (raw.max_s !== undefined) body.max_s = raw.max_s;
        }
        if (route.action === "mark") {
          const raw = await readJson(request, 4 * 1024);
          body = { text: raw.text };
        }
        if (route.action === "grid") body = gridQuery(query);
        const response = await recording(identity.id, id, route.action, body, stored.codespace_name);
        if (response.ok && !QUIET_RECORDING_ACTIONS.has(route.action)) {
          await act(identity, id, RECORDING_LABELS[route.action as keyof typeof RECORDING_LABELS], `${route.method} recording/${route.action}`, request);
        }
        if (response.headers.get("content-type")?.startsWith("video/mp4")) {
          const headers = new Headers({ "Content-Type": "video/mp4", "Cache-Control": NO_STORE, "X-Content-Type-Options": "nosniff" });
          for (const name of ["content-length", "content-disposition"]) { const value = response.headers.get(name); if (value) headers.set(name, value); }
          return new Response(response.body, { headers });
        }
        if (response.headers.get("content-type")?.startsWith("image/jpeg")) {
          const headers = new Headers({ "Content-Type": "image/jpeg", "Cache-Control": NO_STORE, "X-Content-Type-Options": "nosniff" });
          for (const [name, value] of response.headers) if (name.startsWith("x-grid-")) headers.set(name, value);
          return new Response(response.body, { headers });
        }
        let value: Record<string, unknown> = {};
        try { value = await response.json() as Record<string, unknown>; } catch {}
        // A runner without the recording routes answers its generic 404 with no errorCode.
        if (response.status === 404 && typeof value.errorCode !== "string" && value.message === undefined) {
          return json({ error: "runner_update_required", message: runnerUpdateMessage(id, "Recording") }, 503);
        }
        if (!response.ok) {
          const failure = runnerFailure(value);
          const code = failure?.error === "request_failed" ? "recording_failed" : failure?.error ?? "recording_failed";
          const message = failure?.message ?? "The recording request failed. Retry.";
          return json({ error: code, message }, [400, 404, 409, 413, 503].includes(response.status) ? response.status : 502);
        }
        if (route.action === "notes" && query.get("format") === "vtt") {
          const notes = Array.isArray(value.notes) ? value.notes as RecordingNote[] : [];
          return new Response(notesVtt(notes, typeof value.duration_ms === "number" ? value.duration_ms : undefined), {
            headers: { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": NO_STORE, "X-Content-Type-Options": "nosniff" } });
        }
        if (route.action === "notes" && query.get("format") === "srt") {
          // Runner output: keep only well-formed lines, so an older or newer runner cannot break the SRT.
          const spoken = (Array.isArray(value.spoken) ? value.spoken as unknown[] : []).filter((line): line is RecordingNote =>
            !!line && typeof (line as RecordingNote).t_s === "number" && typeof (line as RecordingNote).text === "string");
          const id = typeof value.id === "string" ? value.id.slice(0, 8).replace(/[^0-9a-f]/g, "") : "";
          return new Response(spokenSrt(spoken, typeof value.duration_ms === "number" ? value.duration_ms : undefined), {
            headers: { "Content-Type": "application/x-subrip; charset=utf-8", "Cache-Control": NO_STORE, "X-Content-Type-Options": "nosniff",
              "Content-Disposition": `attachment; filename="emuly-recording-${id}.srt"` } });
        }
        return json(value);
      } catch (error) {
        if (error instanceof InputError) return json({ error: "invalid_input", message: error.message, ...error.extra }, error.status);
        return fail(identity, error, "The recording request could not be confirmed. Retry.");
      }
    },
    /**
     * GET screenshot: the phone screen as a PNG. ?scale=0.5 gives half the width and height,
     * so about a quarter of the image tokens. Use full size for an image the user will see.
     */
    async screenshot(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      if (!screenshot) return json({ error: "not_available", message: "Screenshots are not available on this server." }, 503);
      const raw = new URL(request.url).searchParams.get("scale");
      const scale = raw === null || raw === "" ? undefined : Number(raw);
      if (scale !== undefined && (!Number.isFinite(scale) || scale < 0.1 || scale > 1)) {
        return json({ error: "invalid_input", message: "scale must be a number from 0.1 to 1.", field: "scale", allowed: { min: 0.1, max: 1 } }, 400);
      }
      try {
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || stored.android_state !== "ready") {
          return notReady(id, stored);
        }
        const response = await screenshot(identity.id, id, scale, stored.codespace_name);
        const bytes = await response.arrayBuffer();
        if (!response.headers.get("content-type")?.startsWith("image/png")) throw new Error("Invalid screenshot");
        await act(identity, id, "Took a screenshot", `GET screenshot${scale === undefined ? "" : `?scale=${scale}`}`, request);
        // An older runner ignores scale and sends the full PNG: the header says which one came.
        return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": NO_STORE,
          "X-Content-Type-Options": "nosniff", "X-Screenshot-Scale": response.headers.get("x-screenshot-scale") ?? "1" } });
      } catch (error) { return fail(identity, error, "The screenshot failed. Retry."); }
    },
    /**
     * GET ui: the UI tree as JSON. Each node has text, desc, id, class, bounds, tap [x, y] and flags.
     * Only useful nodes by default; ?all=1 gives every node. The runner retries "null root node".
     */
    async ui(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      if (!ui) return json({ error: "not_available", message: "The UI tree is not available on this server." }, 503);
      const raw = new URL(request.url).searchParams.get("all");
      if (raw !== null && raw !== "0" && raw !== "1") return json({ error: "invalid_input", message: "all must be 0 or 1.", field: "all", allowed: ["0", "1"] }, 400);
      const all = raw === "1";
      try {
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || stored.android_state !== "ready") {
          return notReady(id, stored);
        }
        const response = await ui(identity.id, id, all, stored.codespace_name);
        let value: Record<string, unknown> = {};
        try { value = await response.json() as Record<string, unknown>; } catch {}
        // A runner without /ui answers its generic 404 with no errorCode.
        if (response.status === 404 && typeof value.errorCode !== "string" && value.message === undefined) {
          return json({ error: "runner_update_required", message: `${runnerUpdateMessage(id, "This route")} GET /screenshot works now.` }, 503);
        }
        if (!response.ok) {
          const failure = runnerFailure(value);
          const code = failure?.error === "request_failed" ? "ui_failed" : failure?.error ?? "ui_failed";
          const message = failure?.message ?? "The UI tree could not be read. Retry, or use GET /screenshot.";
          // Why the dump failed (phone/runner/ui-tree.mjs uiFailureReason), for the agent and the diagnostics.
          const reason = typeof value.reason === "string" && /^[a-z_]{1,20}$/.test(value.reason) ? value.reason : undefined;
          return json({ error: code, message, ...(reason ? { reason } : {}) }, response.status === 503 ? 503 : 502);
        }
        await act(identity, id, "Read the UI tree", `GET ui${all ? "?all=1" : ""}`, request);
        return json(value);
      } catch (error) { return fail(identity, error, "The UI tree could not be read. Retry, or use GET /screenshot."); }
    },
    /** POST talkback {action, x?, y?, rate?}: one TalkBack step. The reply says what TalkBack said. */
    async talkback(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      if (!talkback) return json({ error: "not_available", message: "TalkBack is not available on this server." }, 503);
      try {
        const body = await readJson(request, 4 * 1024);
        const action = body.action;
        if (typeof action !== "string" || !(TALKBACK_ACTIONS as readonly string[]).includes(action)) {
          return json({ error: "invalid_input", message: `action must be one of ${TALKBACK_ACTIONS.join(", ")}.`, field: "action", allowed: TALKBACK_ACTIONS }, 400);
        }
        const step: Record<string, unknown> = { action };
        if (action === "focus") {
          for (const name of ["x", "y"] as const) {
            const value = body[name];
            if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 10_000) {
              return json({ error: "invalid_input", message: `focus needs ${name}: a whole number of screen pixels. GET /ui gives a tap point for each element.`, field: name }, 400);
            }
            step[name] = value;
          }
        }
        if (action === "rate") {
          if (talkbackRatePercent(body.rate) === undefined) {
            return json({ error: "invalid_input", message: `rate needs a number from ${TALKBACK_RATE.min} to ${TALKBACK_RATE.max}. 1 is normal speed.`, field: "rate", allowed: TALKBACK_RATE }, 400);
          }
          step.rate = body.rate;
        }
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || stored.android_state !== "ready") return notReady(id, stored);
        const response = await talkback(identity.id, id, step, stored.codespace_name);
        let value: Record<string, unknown> = {};
        try { value = await response.json() as Record<string, unknown>; } catch {}
        if (response.status === 404 && typeof value.errorCode !== "string" && value.message === undefined) {
          return json({ error: "runner_update_required", message: runnerUpdateMessage(id, "TalkBack") }, 503);
        }
        if (!response.ok) {
          // The runner sends {error: <message>, errorCode} (phone/runner/talkback-route.mjs).
          const failure = runnerFailure(value);
          if (response.status === 400 && failure) return json({ error: "invalid_input", message: failure.message }, 400);
          if (response.status === 409) return json({ error: "talkback_off", message: "TalkBack is off. Turn it on first.", fix: { method: "POST", path: `/v1/phones/${id}/talkback`, body: { action: "on" } } }, 409);
          return json({ error: "talkback_failed", message: failure?.message ?? "The TalkBack step failed. Retry." }, response.status === 503 ? 503 : 502);
        }
        // Never log the spoken text: it can hold user data.
        await act(identity, id, `TalkBack ${action.replaceAll("_", " ")}`, `POST talkback ${action}`, request);
        return json(value);
      } catch (error) { return fail(identity, error, "The TalkBack step failed. Retry."); }
    },
    async adb(request: Request, id: string) {
      const note = readAgentNote(request);
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      let args: string[] = [];
      let loggable = false;
      try {
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || stored.android_state !== "ready") {
          return notReady(id, stored);
        }
        const multipart = request.headers.get("content-type")?.startsWith("multipart/form-data") === true;
        let argsValue: unknown;
        let timeoutValue: unknown;
        let uploaded: UploadedFile[] = [];
        if (multipart) {
          const form = await readAdbMultipart(request);
          argsValue = form.args;
          timeoutValue = form.timeout;
          uploaded = form.files;
        } else {
          const body = await readJson(request, 64 * 1024);
          argsValue = body.args;
          timeoutValue = body.timeout_s;
        }
        const input = adbInput(argsValue, timeoutValue, uploaded.length);
        args = input.args;
        noteAdbArgs(request, args);
        const timeout_s = input.timeout_s;
        loggable = true;
        // Future (not done yet): `exec-out screencap -p` sends full PNGs and is most of this route's
        // Fast Origin Transfer. The skill already says to use /screenshot, but old clients still call it.
        // Plan: the runner answers this exact command with JPEG q85 at FULL size (about 3x fewer bytes)
        // and a hint header that points to /screenshot. `"full": true` keeps the exact PNG.
        // Do not halve the size: small text gets too small to read, and retries cost more.
        // Other options to measure first: WebP lossy, WebP lossless or oxipng (exact pixels), AVIF,
        // a frame diff (send nothing when the screen did not change), and retry_after on failures.
        const download = isDownload(args);
        const binary = download || request.headers.get("accept")?.includes("image/png") === true || isScreencap(args);
        const files = uploaded.length
          ? uploaded.map(file => ({ name: file.name, bytes: file.bytes }))
          : undefined;
        const key = request.headers.get("idempotency-key") ?? undefined;
        if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) bad(400, "Idempotency-Key must be 1 to 100 letters, digits, _ . : or -.", { header: "Idempotency-Key" });
        const response = await adb(identity.id, id, { args, timeout_s, binary, ...(files ? { files } : {}), ...(key ? { key } : {}) }, stored.codespace_name);
        if (!response.ok) {
          await record(identity, id, args, -1, note);
          let value: Record<string, unknown> = {};
          try {
            const parsed: unknown = await response.json();
            if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>;
          } catch {}
          if (response.status === 404 || response.status === 405) {
            return json({ error: "runner_update_required", message: runnerUpdateMessage(id, "adb"), ran: false }, 503);
          }
          // ran: false = adb did not start, a retry is safe. true = it ran. "unknown" = it may have run:
          // check the phone before a retry, or retry with the same Idempotency-Key.
          // No `ran` means an old runner or a lost reply: the key may not be kept, so check the screen first.
          const runnerSaid = value.ran === true || value.ran === false || value.ran === "unknown";
          const ran = runnerSaid ? value.ran : "unknown";
          const message = typeof value.error === "string" ? value.error
            : `The phone's reply was lost (HTTP ${response.status}). The command may have run.`;
          const status = [400, 409, 413, 415, 503, 504].includes(response.status) ? response.status : 502;
          const error = status === 409 ? "phone_conflict" : status === 413 ? "output_too_large" : status === 415 ? "invalid_input"
            : status === 503 ? "adb_unavailable" : status === 504 ? "adb_timeout" : "adb_failed";
          return json({ error, message, ran, ...(value.replayed === true ? { replayed: true } : {}),
            ...(runnerSaid ? {} : checkScreenFirst(id, key !== undefined)) }, status === 415 ? 400 : status);
        }
        if (binary && download && response.body) {
          // Stream the file through. Buffering it here would hit the Vercel response limit again.
          await record(identity, id, args, 0, note);
          const headers: Record<string, string> = { "Content-Type": response.headers.get("content-type") ?? "application/octet-stream",
            "Cache-Control": NO_STORE, "X-Content-Type-Options": "nosniff" };
          for (const [name, header] of [["content-disposition", "Content-Disposition"], ["content-length", "Content-Length"]]) {
            const value = response.headers.get(name); if (value) headers[header] = value;
          }
          return new Response(response.body, { headers });
        }
        if (binary) {
          const bytes = await response.arrayBuffer();
          await record(identity, id, args, 0, note);
          const headers: Record<string, string> = { "Content-Type": "image/png", "Cache-Control": NO_STORE,
            "X-Content-Type-Options": "nosniff" };
          if (download) {
            headers["Content-Type"] = response.headers.get("content-type") ?? "application/octet-stream";
            const disposition = response.headers.get("content-disposition");
            if (disposition) headers["Content-Disposition"] = disposition;
          }
          return new Response(bytes, { headers });
        }
        let payload: unknown;
        try { payload = await response.json(); }
        catch { await record(identity, id, args, -1, note); return json({ error: "invalid_response", message: "Invalid adb response. Retry the command." }, 502); }
        try {
          const result = adbResult(payload);
          await record(identity, id, args, result.exit_code, note);
          // A header, so the agent hint can see it without reading a stdout of up to 5 MB.
          const headers: Record<string, string> = {};
          if ("binary_output" in result) headers["X-Emuly-Output"] = "binary";
          if ("talkback_on" in result) headers["X-Emuly-Talkback"] = "on";
          return json(result, 200, headers);
        } catch {
          await record(identity, id, args, -1, note);
          return json({ error: "invalid_response", message: "Invalid adb response. Retry the command." }, 502);
        }
      } catch (error) {
        if (error instanceof InlineLimitError) return json(inlineLimitBody(id), 413);
        if (loggable) await record(identity, id, args, -1, note);
        if (error instanceof InputError) return json({ error: "invalid_input", message: error.message, ...error.extra, ran: false }, error.status);
        // A known refusal (busy, rate limit, bad input) came before adb. Any other failure may be after it.
        const failed = fail(identity, error, "The connection to the phone failed. The command may have run: check the phone, or retry with the same Idempotency-Key.");
        const body = await failed.json() as Record<string, unknown>;
        return json({ ...body, ran: body.error === "request_failed" ? "unknown" : false }, failed.status, Object.fromEntries(failed.headers));
      }
    },
    /**
     * Step 1 of a large upload. JSON in: {args, timeout_s?, files: [{name, size, sha256}]}.
     * JSON out: {url, method, headers, expires_at}. The agent then PUTs the files' bytes, one after another,
     * straight to the phone. The ticket locks the args and each file's size and SHA-256, and it works once.
     */
    async adbUpload(request: Request, id: string) {
      const note = readAgentNote(request);
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      try {
        const body = await readJson(request, 64 * 1024);
        if (!Array.isArray(body.files) || !body.files.length) bad(400, "files must be a list of {name, size, sha256}.", { field: "files" });
        if (body.files.length > ADB_FILES_MAX) bad(400, `Attach at most ${ADB_FILES_MAX} files.`);
        let total = 0;
        const files = body.files.map((file: unknown, index: number) => {
          const item = file as Record<string, unknown> | null;
          if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name || item.name.length > 255
            || !Number.isSafeInteger(item.size) || (item.size as number) < 0
            || typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(item.sha256)) {
            bad(400, `files[${index}] needs name, size in bytes, and sha256 as 64 hex characters.`, { field: `files[${index}]` });
          }
          total += item.size as number;
          return { name: item.name, size: item.size as number, sha256: item.sha256.toLowerCase() };
        });
        if (total > ADB_UPLOAD_MAX_BYTES) {
          return json({ error: "upload_too_large", limit_bytes: ADB_UPLOAD_MAX_BYTES,
            message: `Attach at most ${ADB_UPLOAD_MAX_BYTES / (1024 * 1024)} MB in total.` }, 413);
        }
        const { args, timeout_s } = adbInput(body.args, body.timeout_s, files.length);
        if (total > DIRECT_PUT_MAX_BYTES) {
          // A ticket here would only meet GitHub's HTML 413. Name the route that works instead.
          const apk = args[0] === "install";
          return json({ error: "upload_too_large", limit_bytes: DIRECT_PUT_MAX_BYTES,
            message: `GitHub's port proxy takes at most ${DIRECT_PUT_MAX_BYTES / (1024 * 1024)} MB in one upload. `
              + (apk ? `Install this APK with POST /v1/phones/${id}/app-installs?direct=1 ({"source":"upload",...}), then PUT 4 MiB chunks to the direct url in the answer, or run emuly install, which does this.`
                : args[0] === "install-multiple" ? "Install the split APKs one at a time, or make each upload at most 16 MB."
                : `Put the file at an HTTPS URL and use POST /v1/phones/${id}/file-fetches, or split it into parts of at most 16 MB.`),
            ...(apk ? { fix: { method: "POST", path: `/v1/phones/${id}/app-installs?direct=1` } } : {}) }, 413);
        }
        if (!FILE_COMMANDS.has(args[0])) bad(400, "adb/upload runs only install, install-multiple or push. Send other commands to /adb.", { field: "args", allowed: ["install", "install-multiple", "push"] });
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        if (stored.state !== "running" || stored.android_state !== "ready") {
          return notReady(id, stored);
        }
        const issued = await uploadTicket?.(identity.id, id, { args, timeout_s, files });
        if (!issued) {
          return json({ error: "direct_upload_unavailable", limit_bytes: ADB_INLINE_MAX_BYTES,
            message: `Direct upload is not available for this phone. Send files of at most ${ADB_INLINE_MAX_BYTES / (1024 * 1024)} MB to POST /v1/phones/${id}/adb, or install an APK with POST /v1/phones/${id}/app-installs.` }, 503);
        }
        // The audit log gets the command when Emuly signs it. The phone runs only these args.
        await record(identity, id, args, 0, note);
        return json({ url: issued.url, method: "PUT", expires_at: new Date(issued.exp).toISOString(),
          headers: { Authorization: `Emuly-Ticket ${issued.ticket}`, "Content-Type": "application/octet-stream" },
          message: "PUT the bytes of file0, file1, … one after another as the body, before expires_at. The ticket works once." });
      } catch (error) {
        if (error instanceof InputError) return json({ error: "invalid_input", message: error.message, ...error.extra }, error.status);
        return fail(identity, error, "The upload ticket could not be made. Retry.");
      }
    },
  };
}
