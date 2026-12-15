import { test } from "node:test";
import assert from "node:assert/strict";
import { addAgentHelp, addJobHelp, callerOf, withAgentHelp } from "./agent-help.ts";
import { installFinished } from "./phone/phone-apps-contract.ts";
import { V1_ROUTES } from "./v1-routes.ts";

const BASE = "https://emuly.example";
const ctx = (status: number, pathname: string, headers: Record<string, string> = {}, retryAfter?: string) =>
  ({ status, pathname, headers: new Headers(headers), baseUrl: BASE, retryAfter });
const curl = { "user-agent": "curl/8.5.0", authorization: "Bearer k" };

/** Every fix path must be a real /v1 route, so an agent never follows a fix into a 404. */
function assertRoute(fix: { method: string; path: string; then?: unknown } | undefined) {
  if (!fix) return;
  const path = fix.path.split("?")[0]!;
  const known = V1_ROUTES.some(route => {
    const [method, template] = route.split(" ") as [string, string];
    const pattern = new RegExp(`^${template.split("/").map(part => part.startsWith("{")
      ? (part.includes("|") ? `(?:${part.slice(1, -1)})` : "[^/]+") : part).join("/")}/?$`);
    return method === fix.method && pattern.test(path);
  });
  assert.ok(known, `${fix.method} ${path} is not a /v1 route`);
  assertRoute(fix.then as typeof fix | undefined);
}

test("callerOf tells the CLI, PowerShell, curl, the skill and the browser apart", () => {
  assert.equal(callerOf(new Headers({ "x-emuly-client": "cli/abc1234" })), "cli");
  assert.equal(callerOf(new Headers({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.22631; en-US) WindowsPowerShell/5.1.22621", authorization: "Bearer k" })), "powershell");
  assert.equal(callerOf(new Headers({ "user-agent": "Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) PowerShell/7.4.1" })), "powershell");
  assert.equal(callerOf(new Headers(curl)), "curl");
  assert.equal(callerOf(new Headers({ ...curl, "x-emuly-skill": "0123456789ab" })), "skill");
  assert.equal(callerOf(new Headers({ "user-agent": "Mozilla/5.0 (X11; Linux) Chrome/130" })), "browser");
  assert.equal(callerOf(new Headers({ "user-agent": "python-requests/2.32", authorization: "Bearer k" })), "other");
});

test("unauthorized gets a reason and the device sign-in, the same for any bad key", () => {
  const missing = addAgentHelp({ error: "unauthorized" }, ctx(401, "/v1/phones", { "user-agent": "curl/8" }));
  assert.equal(missing.reason, "missing_credentials");
  assert.match(String(missing.message), /device sign-in\. Sign-in details: \/llms\.txt\.$/);
  const bad = addAgentHelp({ error: "unauthorized" }, ctx(401, "/v1/phones", curl));
  assert.equal(bad.reason, "invalid_credentials");
  assert.equal(bad.needs_user, true);
  assert.match(String(bad.message), /device sign-in\. Sign-in details: \/llms\.txt\.$/);
  assertRoute(bad.fix as never);
});

test("use_cli goes to every caller but the CLI and the browser, with the right shell", () => {
  const help = addAgentHelp({ error: "unauthorized" }, ctx(401, "/v1/phones", curl));
  assert.deepEqual((help.use_cli as { install: string }).install, `curl -fsSL ${BASE}/v1/cli --create-dirs -o ~/.config/emuly/emuly.mjs`);
  const ps = addAgentHelp({ error: "busy" }, ctx(409, "/v1/phones/p-1/adb", { "user-agent": "Mozilla/5.0 WindowsPowerShell/5.1" }));
  assert.match((ps.use_cli as { install: string }).install, /^curl\.exe /);
  assert.equal((ps.use_cli as { then: string }).then, "node $HOME/.config/emuly/emuly.mjs install p-1 app.apk");
  assert.equal(addAgentHelp({ error: "busy" }, ctx(409, "/v1/phones/p-1/adb", { "x-emuly-client": "cli/abc1234" })).use_cli, undefined);
  assert.equal(addAgentHelp({ error: "busy" }, ctx(409, "/v1/phones/p-1/adb", { "user-agent": "Mozilla/5.0 Chrome" })).use_cli, undefined);
});

test("known codes get a fix that is a real route; a route's own fields are kept", () => {
  const notFound = addAgentHelp({ error: "not_found", message: "Phone not found." }, ctx(404, "/v1/phones/p-9/adb", curl));
  assertRoute(notFound.fix as never);
  const runner = addAgentHelp({ error: "runner_update_required", message: "m" }, ctx(503, "/v1/phones/p-1/ui", curl));
  assertRoute(runner.fix as never);
  assertRoute(runner.if_fix_fails as never);
  assert.deepEqual((runner.fix as { repeat_until: unknown }).repeat_until, { status: "ready" });
  const own = addAgentHelp({ error: "busy", max_retries: 9 }, ctx(409, "/v1/phones/p-1/adb", curl, "5"));
  assert.equal(own.max_retries, 9);
  assert.equal(own.retry_after, 5);
  const failed = addAgentHelp({ error: "request_failed", message: "x" }, ctx(502, "/v1/phones", curl));
  assert.equal(failed.retry_after, 3);
  assert.equal(failed.max_retries, 1);
  // Not our error shape: unchanged.
  assert.deepEqual(addAgentHelp({ message: "x" }, ctx(500, "/v1/phones", curl)), { message: "x" });
});

test("withAgentHelp keeps status and headers and skips non-errors and non-JSON", async () => {
  const request = new Request(`${BASE}/v1/phones/p-1/adb`, { headers: curl });
  const ok = Response.json({ a: 1 });
  assert.equal(await withAgentHelp(ok, request, BASE), ok);
  const png = new Response("x", { status: 500, headers: { "content-type": "image/png" } });
  assert.equal(await withAgentHelp(png, request, BASE), png);
  const busy = Response.json({ error: "busy", message: "m" }, { status: 409, headers: { "Retry-After": "5", "Cache-Control": "private, no-store" } });
  const helped = await withAgentHelp(busy, request, BASE);
  assert.equal(helped.status, 409);
  assert.equal(helped.headers.get("retry-after"), "5");
  assert.equal(helped.headers.get("cache-control"), "private, no-store");
  const body = await helped.json() as Record<string, unknown>;
  assert.equal(body.retry_after, 5);
  assert.ok(body.use_cli);
});

test("a lost adb reply (ran unknown) never gets a plain retry", () => {
  for (const code of ["adb_timeout", "adb_failed", "request_failed", "timeout"]) {
    const bare = addAgentHelp({ error: code, message: "x", ran: "unknown" }, ctx(504, "/v1/phones/p-1/adb", curl));
    assertRoute(bare.fix as never);
    assert.deepEqual(bare.fix, { method: "GET", path: "/v1/phones/p-1/screenshot" }, code);
    assert.deepEqual(bare.if_fix_fails, { send_again: true, new_idempotency_key: true });
    assert.equal(bare.max_retries, 1);
    const keyed = addAgentHelp({ error: code, message: "x", ran: "unknown" }, ctx(504, "/v1/phones/p-1/adb", { ...curl, "idempotency-key": "tap-1" }));
    assert.deepEqual(keyed.fix, { same_request: true, same_idempotency_key: true }, code);
    assert.equal(keyed.max_retries, 2);
    assert.ok(!JSON.stringify(keyed).includes("tap-1"), "the key is never echoed");
  }
  const notRun = addAgentHelp({ error: "request_failed", message: "x", ran: false }, ctx(502, "/v1/phones/p-1/adb", curl));
  assert.equal(notRun.retry_after, 3);
  assert.equal(notRun.max_retries, 1);
});

test("refusals that are not bad input get a fitting fix", async () => {
  const { PhoneStateError, phoneInputReply } = await import("./phone/phone-errors.ts");
  const limit = phoneInputReply(new PhoneStateError("limit_reached", "You can have up to 2 phones here."));
  const helped = addAgentHelp(limit.body, ctx(limit.status, "/v1/phones", curl));
  assert.equal(helped.needs_user, true);
  assertRoute(helped.fix as never);
  const state = phoneInputReply(new PhoneStateError("phone_conflict", "Only a stopped phone can be kept.", { reason: "state" }));
  const stateHelp = addAgentHelp(state.body, ctx(409, "/v1/phones/p-1/keep", curl));
  assert.deepEqual(stateHelp.fix, { method: "GET", path: "/v1/phones/p-1" });
  // An adb phone_conflict (a busy runner) keeps no state fix.
  assert.equal(addAgentHelp({ error: "phone_conflict", message: "x", ran: false }, ctx(409, "/v1/phones/p-1/adb", curl)).fix, undefined);
});

test("every error code has a section in the skill's errors page, and every section is a code", async () => {
  const { readFileSync } = await import("node:fs");
  const { ERROR_CODES, ERRORS_DOC } = await import("./error-codes.ts");
  const page = readFileSync(new URL(`../content/skills/emuly-playbook/${ERRORS_DOC}`, import.meta.url), "utf8");
  const headings = [...page.matchAll(/^## (\S+)$/gm)].map(match => match[1]);
  assert.deepEqual([...headings].sort(), [...ERROR_CODES].sort());
  const helped = addAgentHelp({ error: "busy", message: "x" }, ctx(409, "/v1/phones/p-1/start", curl));
  assert.equal(helped.docs, `${BASE}/.well-known/skills/emuly-playbook/${ERRORS_DOC}#busy`);
  assert.equal(addAgentHelp({ error: "made_up", message: "x" }, ctx(409, "/v1/phones", curl)).docs, undefined);
});

test("a code that is an Object method name gets no helper", () => {
  for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const out = addAgentHelp({ error: code, message: "x" }, ctx(400, "/v1/phones/p-1"));
    assert.equal(out.error, code);
    assert.equal(out.fix, undefined);
  }
});

test("every code the runner throws is a known code or an alias, so it gets its docs", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { CODE_ALIASES, isErrorCode } = await import("./error-codes.ts");
  const dir = new URL("../phone/runner/", import.meta.url);
  // Error codes: fail(status, code), new XError(status, code), and errorCode / error_code fields of failed jobs.
  const pattern = /(?:fail|Error)\(\s*\d{3},\s*"([a-z_]+)"|(?:errorCode|error_code): *(?:[^"{}]*\? *)?"([a-z_]+)"(?: *: *"([a-z_]+)")?/g;
  const codes = new Set<string>();
  for (const name of readdirSync(dir).filter(file => file.endsWith(".mjs") && !file.includes(".test."))) {
    for (const match of readFileSync(new URL(name, dir), "utf8").matchAll(pattern)) for (const code of match.slice(1)) if (code) codes.add(code);
  }
  assert.ok(codes.size > 40, `only ${codes.size} codes found: the scan pattern is broken`);
  const unknown = [...codes].filter(code => !isErrorCode(code) && !Object.hasOwn(CODE_ALIASES, code));
  assert.deepEqual(unknown, []);
  for (const target of Object.values(CODE_ALIASES)) assert.ok(isErrorCode(target));
});

test("an unknown install points to the install list; another not_found on a phone route does not", () => {
  const gone = addAgentHelp({ error: "not_found", message: "Installation not found." }, ctx(404, "/v1/phones/p-1/app-installs/j/complete", curl));
  assert.deepEqual(gone.fix, { method: "GET", path: "/v1/phones/p-1/app-installs" });
  assertRoute(gone.fix as never);
  assert.match(String(gone.hint), /restart.*clears finished installs.*GET \/v1\/phones\/p-1\/apps /);
  assert.equal(addAgentHelp({ error: "not_found", message: "This file fetch is unknown." }, ctx(404, "/v1/phones/p-1/file-fetches/j", curl)).fix, undefined);
});

test("runner codes get a next step where one helps", () => {
  const apps = addAgentHelp({ error: "not_installed", message: "x" }, ctx(404, "/v1/phones/p-1/apps/open", curl));
  assert.deepEqual(apps.fix, { method: "GET", path: "/v1/phones/p-1/apps" });
  assert.equal(apps.docs, `${BASE}/.well-known/skills/emuly-playbook/references/tasks/errors.md#not_installed`);
  assert.deepEqual(addAgentHelp({ error: "operation_active", message: "x" }, ctx(409, "/v1/phones/p-1/file-fetches", curl)).fix,
    { method: "GET", path: "/v1/phones/p-1/file-fetches" });
  assert.deepEqual(addAgentHelp({ error: "operation_active", message: "x" }, ctx(409, "/v1/phones/p-1/app-installs", curl)).fix,
    { method: "GET", path: "/v1/phones/p-1/app-installs" });
  // With the active install, the exact wait and cancel calls.
  const job = "/v1/phones/p-1/app-installs/11111111-1111-4111-8111-111111111111";
  const blocked = (active: object) => addAgentHelp({ error: "operation_active", message: "x", active: { id: job.slice(-36), ...active } }, ctx(409, "/v1/phones/p-1/app-installs", curl));
  const downloading = blocked({ stage: "downloading", canCancel: true });
  assert.equal((downloading.fix as { path: string }).path, job);
  for (const stage of (downloading.fix as any).repeat_until.stage) assert.equal(installFinished(stage), true);
  assert.deepEqual(downloading.cancel, { method: "POST", path: `${job}/cancel` });
  assertRoute(downloading.fix as never); assertRoute(downloading.cancel as never);
  assert.deepEqual(blocked({ stage: "uploading", canCancel: true }).fix, { method: "GET", path: job }, "an abandoned upload never ends by a wait");
  assert.equal(blocked({ stage: "installing", canCancel: false }).cancel, undefined);
  // A missing setup tool: stop, wait for stopped, start, wait for ready.
  const restart = addAgentHelp({ error: "ffmpeg_missing", message: "x" }, ctx(503, "/v1/phones/p-1/recording/grid", curl)).fix as Record<string, any>;
  assert.deepEqual([restart.path, restart.then.path, restart.then.then.path, restart.then.then.then.path],
    ["/v1/phones/p-1/stop", "/v1/phones/p-1?wait_for=stopped&timeout_s=60", "/v1/phones/p-1/start", "/v1/phones/p-1?wait_for=ready&timeout_s=60"]);
  // Never a fix that stops a recording the agent may not own.
  assert.deepEqual(addAgentHelp({ error: "recording_busy", message: "x" }, ctx(409, "/v1/phones/p-1/recording/start", curl)).fix,
    { method: "GET", path: "/v1/phones/p-1/recording/status" });
});

const JOBS = "/v1/phones/p-1/app-installs";
test("failed install and file fetch jobs in 200 replies get docs; other jobs and routes do not change", async () => {
  const failed = addJobHelp({ id: "j", stage: "failed", errorCode: "signature_mismatch" }, BASE, JOBS);
  assert.equal(failed.docs, `${BASE}/.well-known/skills/emuly-playbook/references/tasks/errors.md#signature_mismatch`);
  const list = addJobHelp({ fetches: [{ stage: "failed", error_code: "checksum_mismatch" }, { stage: "done" }] }, BASE, "/v1/phones/p-1/file-fetches");
  assert.deepEqual((list.fetches as Record<string, unknown>[]).map(job => job.docs !== undefined), [true, false]);
  assert.equal(addJobHelp({ stage: "failed", errorCode: "made_up" }, BASE, JOBS).docs, undefined);
  const request = new Request(`${BASE}/v1/phones/p-1/app-installs/j`, { headers: curl });
  const reply = await withAgentHelp(Response.json({ id: "j", stage: "failed", errorCode: "split_apk" }), request, BASE);
  assert.equal((await reply.json()).docs, `${BASE}/.well-known/skills/emuly-playbook/references/tasks/errors.md#split_apk`);
  const done = Response.json({ id: "j", stage: "done" });
  assert.equal(await withAgentHelp(done, request, BASE), done);
  const apps = Response.json({ apps: [] });
  assert.equal(await withAgentHelp(apps, new Request(`${BASE}/v1/phones/p-1/apps`), BASE), apps);
});

test("a failed install says the next step; a file fetch does not get install steps", () => {
  const page = addJobHelp({ stage: "failed", errorCode: "web_page", hint: "Call complete now", message: "m" }, BASE, JOBS);
  assert.match(String(page.hint), /node ~\/\.config\/emuly\/emuly\.mjs install p-1 app\.apk/, "the stale cached-APK hint is replaced");
  assert.equal(page.message, "m");
  const unsure = addJobHelp({ operations: [{ stage: "interrupted", errorCode: "uncertain_outcome" }] }, BASE, JOBS);
  assert.deepEqual((unsure.operations as Record<string, unknown>[])[0]!.fix, { method: "GET", path: "/v1/phones/p-1/apps" });
  const tools = addJobHelp({ stage: "failed", errorCode: "tools_unavailable" }, BASE, JOBS);
  assert.equal((tools.fix as { path: string }).path, "/v1/phones/p-1/stop");
  assertRoute(tools.fix as never);
  const fetched = addJobHelp({ stage: "failed", error_code: "download_failed" }, BASE, "/v1/phones/p-1/file-fetches/j");
  assert.equal(fetched.hint, undefined);
});

test("installs that end with no code get a next step from their stage, and lose the cached-APK hint", () => {
  const ended = (stage: string) => addJobHelp({ stage, hint: "Call complete now", message: "m" }, BASE, JOBS);
  assert.deepEqual(ended("interrupted").fix, { method: "GET", path: "/v1/phones/p-1/apps" });
  for (const stage of ["cancelled", "expired", "interrupted"]) assert.doesNotMatch(String(ended(stage).hint), /Call complete/, stage);
  assert.equal(ended("uploading").hint, "Call complete now");
  assert.equal(ended("succeeded").hint, "Call complete now");
});

test("storage_full asks about apps only when Android storage is full, not the codespace disk", () => {
  const full = (message: string) => addJobHelp({ stage: "failed", errorCode: "storage_full", message }, BASE, JOBS);
  const disk = full("The phone needs more free disk space before installation.");
  assert.match(String(disk.hint), /Do not uninstall apps/);
  assert.deepEqual(disk.fix, { method: "GET", path: "/v1/phones/p-1" });
  // A create answers 507 before there is a job.
  const refused = addAgentHelp({ error: "storage_full", message: "The phone needs more free disk space before installation." }, ctx(507, "/v1/phones/p-1/app-installs", curl));
  assert.deepEqual([refused.hint, refused.fix], [disk.hint, disk.fix]);
  assert.match(String(addJobHelp({ stage: "failed", errorCode: "version_downgrade" }, BASE, JOBS).hint), /new key/);
  assert.match(String(full("The phone does not have enough free storage.").hint), /which ones to uninstall/);
});

test("every install hint is complete and fits the dashboard's 512 characters", async () => {
  const { ERROR_CODES } = await import("./error-codes.ts");
  for (const errorCode of ERROR_CODES) {
    const { hint } = addJobHelp({ stage: "failed", errorCode }, BASE, `/v1/phones/phone-${"a".repeat(30)}/app-installs`, "powershell");
    if (hint === undefined) continue;
    assert.ok(String(hint).length <= 512, errorCode); assert.doesNotMatch(String(hint), /\{upload\}/, errorCode);
  }
});
