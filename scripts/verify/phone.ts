// pnpm verify:phone: the real-phone check of docs/verify-and-ci-plan.md section 4. It runs against
// a real Emuly server (default https://emuly.xyz) with a real phone in the user's codespace.
// It reuses a running or stopped phone (it creates one only with --create) and NEVER deletes one.
// Each step records pass/fail; the table goes to .verify/phone/result.md (times in IST).
//
// Usage: pnpm verify:phone [--key-file <path>] [--base https://emuly.xyz] [--phone <id>] [--apk <file>]
//        [--gh-user <login>] [--login (sign in once, then exit)] [--create] [--keep-running] [--no-browser] [--only <text>]
// The agent key is found as bin/emuly.mjs finds it (see findKey) and sent only in the Authorization header. It is never printed.
// The Links and Apps panel checks open a real Chromium window with its own profile in
// .verify/phone/profile; sign in there once, the script waits up to 5 min.
// The runner version is read from GET /health in the codespace over `gh codespace ssh`.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { PORTS, RUNNER_VERSION } from "../../phone/runner/contracts.mjs";
import { ROOT, sleep } from "./runner-sim.ts";
import { check, until } from "./world.ts";

const OUT = new URL(".verify/phone/", ROOT);
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const KEY = findKey();
const BASE = (option("--base") ?? "https://emuly.xyz").replace(/\/$/, "");
const only = option("--only") ?? "";
const CHUNK = 4 * 1024 * 1024;
// Small F-Droid apps. The current build is looked up at run time (F-Droid keeps only recent builds).
const UPLOAD_PACKAGE = "org.fossify.math";
const URL_PACKAGES = ["de.markusfisch.android.binaryeye", "org.fossify.notes"];
const BIG_PACKAGE = "org.mozilla.fennec_fdroid"; // about 80 MB, so a cancel lands before it finishes
const LINK_PORT = 38777;
const LINK_REPLY = `emuly-verify-${randomUUID().slice(0, 8)}`;

type Json = Record<string, any>;
type Result = { name: string; ok: boolean; at: Date; ms: number; detail: string };
const results: Result[] = [];
const ist = (date: Date) => date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });

async function main() {
  mkdirSync(OUT, { recursive: true });
  const children: ChildProcess[] = [];
  const servers: Server[] = [];
  let browser: BrowserContext | undefined;
  let id = option("--phone") ?? "";
  let codespace = "";
  try {
    // Sign-in first, while the person is at the screen. The profile keeps it, so later runs skip it.
    if (!flag("--no-browser")) await step("browser: signed in to the Emuly console", async () => {
      const { chromium } = await import("playwright");
      browser = await chromium.launchPersistentContext(fileURLToPath(new URL("profile", OUT)), { channel: "chrome", headless: false, viewport: { width: 1400, height: 900 } });
      const tab = browser.pages()[0] ?? await browser.newPage();
      await tab.goto(`${BASE}/app`);
      if (new URL(tab.url()).pathname.startsWith("/login")) {
        console.log(`WAITING: sign in to ${new URL(BASE).host} in the Chrome window (one time; the profile in .verify/phone/profile keeps it). Up to 5 min.`);
        await tab.waitForURL(url => url.pathname.startsWith("/app"), { timeout: 5 * 60_000 });
      }
      return "signed in";
    });
    const page = browser?.pages()[0];
    if (flag("--login")) return;
    await step("phone: reuse or start, wait for Android ready", async () => {
      id ||= await pickPhone();
      const phone = await api("GET", `/v1/phones/${id}`);
      if (!(phone.state === "running" && phone.android_state === "ready")) {
        if (phone.state !== "running") await api("POST", `/v1/phones/${id}/start`);
        await waitFor(id, "ready", 20 * 60_000);
      }
      await sleep(15_000); // The home screen loads a little after android_state is ready.
      return `${id} (${phone.device_preset ?? "generic"})`;
    });
    if (!results.at(-1)?.ok) throw new Error("the phone is not ready, so the other steps cannot run");
    await step(`runner: /health version is ${RUNNER_VERSION}`, async () => {
      codespace = (await api("GET", `/v1/phones/${id}/links`)).codespace_name;
      check(codespace, "no codespace_name");
      const out = spawnSync("gh", ["codespace", "ssh", "-c", codespace, "--", "curl", "-s", `127.0.0.1:${PORTS.RUNNER}/health`], { encoding: "utf8", timeout: 90_000, env: ghEnv() });
      const health = JSON.parse(out.stdout.slice(out.stdout.indexOf("{")));
      check(health.version === RUNNER_VERSION, `runner ${health.version}, want ${RUNNER_VERSION}`);
      check(health.booted === true, "runner says Android is not booted");
      return `version ${health.version}, scripts ${health.scripts}`;
    });
    await step("screenshot: a PNG of the screen", async () => {
      const response = await call("GET", `/v1/phones/${id}/screenshot`, undefined, { "X-Emuly-Note": "verify: screenshot" });
      const bytes = Buffer.from(await response.arrayBuffer());
      check(response.ok, `status ${response.status}`);
      check(bytes.subarray(1, 4).toString() === "PNG", "not a PNG");
      check(bytes.length > 20_000, `only ${bytes.length} bytes (blank screen?)`);
      writeFileSync(new URL("screenshot.png", OUT), bytes);
      return `${bytes.length} bytes`;
    });
    await step("video: a 5 s recording has frames", async () => {
      const started = await api("POST", `/v1/phones/${id}/recording/start`, { max_s: 30 });
      check(started.first_frame_ms !== null && started.first_frame_ms !== undefined, "no first frame");
      await api("POST", `/v1/phones/${id}/adb`, { args: ["shell", "input", "keyevent", "KEYCODE_HOME"] }, { "X-Emuly-Note": "verify: home key" });
      await sleep(5000);
      const stopped = await api("POST", `/v1/phones/${id}/recording/stop`);
      check(stopped.frames > 10, `${stopped.frames} frames`);
      const file = await call("GET", `/v1/phones/${id}/recording/file`);
      const mp4 = Buffer.from(await file.arrayBuffer());
      check(file.ok && mp4.subarray(4, 8).toString() === "ftyp", "not an MP4");
      writeFileSync(new URL("recording.mp4", OUT), mp4);
      return `${stopped.frames} frames, ${stopped.duration_ms} ms, first frame ${started.first_frame_ms} ms, ${mp4.length} bytes`;
    });
    if (page) await step("browser: the phone page shows the running phone", async () => {
      await page.goto(`${BASE}/app/phones/${id}`);
      await page.getByText("running", { exact: true }).first().waitFor({ timeout: 30_000 });
      return page.url();
    });
    await step("apps: 1 APK upload in 4 MiB chunks, succeeded", async () => {
      const file = option("--apk") ?? await fetchApk(UPLOAD_PACKAGE);
      const operation = await uploadApk(id, file);
      const done = await finish(id, operation.id);
      check(done.stage === "succeeded", `stage ${done.stage}: ${done.message ?? ""}`);
      return `${done.packageId ?? UPLOAD_PACKAGE}, ${statSync(file).size} bytes`;
    });
    await step("apps: 2 URL installs sent at once: one runs, one gets 409 operation_active; then both succeed", async () => {
      // The runner runs one install at a time per phone (phone/runner/apps.mjs). The second request
      // must get 409 operation_active with the active install and a fix that reads it; it then runs after the first.
      const urls = await Promise.all(URL_PACKAGES.map(fdroidUrl));
      const sent = await Promise.all(urls.map(url => call("POST", `/v1/phones/${id}/app-installs`, { source: "url", key: randomUUID(), url })
        .then(async response => ({ url, status: response.status, body: await response.json() as Json }))));
      const ran = sent.filter(item => item.status < 300);
      const refused = sent.filter(item => item.status === 409);
      check(ran.length === 1 && refused.length === 1, `statuses ${sent.map(item => item.status).join(", ")}`);
      check(refused[0]!.body.error === "operation_active", `error ${refused[0]!.body.error}`);
      const active = ran[0]!.body.id;
      check(refused[0]!.body.active?.id === active, `active ${JSON.stringify(refused[0]!.body.active)}`);
      check(refused[0]!.body.fix?.path === `/v1/phones/${id}/app-installs/${active}`, `fix ${JSON.stringify(refused[0]!.body.fix)}`);
      if (page) await page.goto(`${BASE}/app/phones/${id}?tab=apps`);
      const first = await finish(id, ran[0]!.body.id);
      check(first.stage === "succeeded", `${ran[0]!.url}: stage ${first.stage}: ${first.message ?? ""}`);
      const again = await api("POST", `/v1/phones/${id}/app-installs`, { source: "url", key: randomUUID(), url: refused[0]!.url });
      const second = await finish(id, again.id);
      check(second.stage === "succeeded", `${refused[0]!.url}: stage ${second.stage}: ${second.message ?? ""}`);
      return `409 with fix; then ${first.packageId}, ${second.packageId}`;
    });
    if (page) await step("browser: Apps panel shows the installs", async () => {
      const panel = page.getByRole("region", { name: "Apps" });
      await panel.waitFor({ timeout: 20_000 });
      await page.getByRole("article", { name: "Installation progress" }).getByText("App installed").first().waitFor({ timeout: 30_000 });
      await page.screenshot({ path: fileURLToPath(new URL("apps-panel.png", OUT)) });
      return "App installed shown";
    });
    await step("apps: a URL that is not an APK fails", async () => {
      const op = await api("POST", `/v1/phones/${id}/app-installs`, { source: "url", key: randomUUID(), url: `${BASE}/llms.txt` });
      const done = await finish(id, op.id);
      check(done.stage === "failed", `stage ${done.stage}`);
      if (page) await page.getByText(new URL(BASE).host).first().waitFor({ timeout: 15_000 }).catch(() => {});
      return `${done.errorCode ?? ""} ${done.message ?? ""}`.trim();
    });
    await step("apps: a large URL install is cancelled", async () => {
      const op = await api("POST", `/v1/phones/${id}/app-installs`, { source: "url", key: randomUUID(), url: await fdroidUrl(BIG_PACKAGE) });
      await sleep(1500);
      await api("POST", `/v1/phones/${id}/app-installs/${op.id}/cancel`);
      const done = await finish(id, op.id);
      check(done.stage === "cancelled", `stage ${done.stage}`);
      return `cancelled at ${done.bytesReceived ?? 0} bytes`;
    });
    await step("apps: the inventory lists the 3 installed apps", async () => {
      const inventory = JSON.stringify(await api("GET", `/v1/phones/${id}/apps`));
      const missing = [UPLOAD_PACKAGE, ...URL_PACKAGES].filter(name => !inventory.includes(name));
      check(missing.length === 0, `missing ${missing.join(", ")}`);
      return "all 3 listed";
    });
    await step(`link: emuly link ${LINK_PORT} opens; the phone reaches this computer`, async () => {
      const server = createServer(socket => { socket.on("error", () => {}); socket.end(`${LINK_REPLY}\n`); }).listen(LINK_PORT, "127.0.0.1");
      servers.push(server);
      const cli = spawn(process.execPath, ["bin/emuly.mjs", "link", id, String(LINK_PORT)], {
        cwd: fileURLToPath(ROOT), env: { ...process.env, EMULY_KEY: KEY, EMULY_BASE_URL: BASE }, stdio: ["ignore", "pipe", "pipe"] });
      children.push(cli);
      let output = "";
      cli.stdout.on("data", data => { output += data; });
      cli.stderr.on("data", data => { output += data; });
      await until(async () => check(/^\{.*\}$/m.test(output), "no JSON line yet"), 120_000, cli);
      const links = await api("GET", `/v1/phones/${id}/links`);
      check(JSON.stringify(links).includes(String(LINK_PORT)), "the port is not in GET /links");
      const reach = (await until(async () => {
        const reply = await api("POST", `/v1/phones/${id}/adb`, { args: ["shell", `(sleep 2) | toybox nc -w 3 127.0.0.1 ${LINK_PORT} 2>&1; echo exit=$?`] }, { "X-Emuly-Note": "verify: read the link" });
        check(String(reply.stdout).includes(LINK_REPLY), `phone read: ${JSON.stringify(String(reply.stdout).slice(0, 120))} stderr ${JSON.stringify(String(reply.stderr ?? "").slice(0, 120))}`);
        return reply;
      }, 30_000)) as Json;
      if (page) {
        await page.goto(`${BASE}/app/phones/${id}`);
        await until(async () => check(await page.getByText(`Port ${LINK_PORT}`).locator("..").getByText("Open").count() > 0, `Port ${LINK_PORT} Open`), 30_000);
        await page.screenshot({ path: fileURLToPath(new URL("links-open.png", OUT)) });
      }
      return `phone read the reply (exit ${reach.exit_code})${page ? "; Links panel: Open" : ""}`;
    });
    await step("link: close, then the port is gone", async () => {
      for (const child of children.splice(0)) child.kill();
      for (const server of servers.splice(0)) server.close();
      await call("DELETE", `/v1/phones/${id}/links?port=${LINK_PORT}`);
      await until(async () => check(!JSON.stringify(await api("GET", `/v1/phones/${id}/links`)).includes(`${LINK_PORT}`), "still listed"), 30_000);
      if (page) {
        await until(async () => check(await page.getByText(`Port ${LINK_PORT}`).count() === 0, "the Links panel still shows the port"), 30_000);
        await page.screenshot({ path: fileURLToPath(new URL("links-closed.png", OUT)) });
      }
      return page ? "GET /links and the Links panel" : "GET /links";
    });
    if (!flag("--keep-running")) await step("phone: stop (the phone is kept, never deleted)", async () => {
      await api("POST", `/v1/phones/${id}/stop`);
      await waitFor(id, "stopped", 5 * 60_000);
      return "stopped";
    });
  } catch (error) {
    console.log(`STOP ${error instanceof Error ? error.message : error}`);
  } finally {
    for (const child of children) child.kill();
    for (const server of servers) server.close();
    await browser?.close().catch(() => {});
    report(id);
  }
}

// ---------------------------------------------------------------- steps and report

async function step(name: string, work: () => Promise<string>) {
  if (only && !name.includes(only) && !name.startsWith("phone: reuse") && !name.startsWith("browser: signed in")) return;
  const at = new Date();
  console.log(`... ${name}`);
  try {
    const detail = await work();
    results.push({ name, ok: true, at, ms: Date.now() - at.getTime(), detail });
    console.log(`PASS ${name}: ${detail}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, at, ms: Date.now() - at.getTime(), detail });
    console.log(`FAIL ${name}: ${detail}`);
  }
}

function report(id: string) {
  const cell = (text: string) => text.replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 160);
  const lines = [`# verify:phone ${BASE}, phone ${id || "-"}`, "",
    `Runner wanted: ${RUNNER_VERSION}. Passed ${results.filter(r => r.ok).length} of ${results.length}.`, "",
    "| Result | Step | Started (IST) | Time | Detail |", "|---|---|---|---|---|",
    ...results.map(r => `| ${r.ok ? "PASS" : "FAIL"} | ${cell(r.name)} | ${ist(r.at)} | ${(r.ms / 1000).toFixed(1)} s | ${cell(r.detail)} |`)];
  writeFileSync(new URL("result.md", OUT), lines.join("\n") + "\n");
  writeFileSync(new URL("result.json", OUT), JSON.stringify(results, null, 2));
  console.log("\n" + lines.join("\n"));
  process.exitCode = results.length > 0 && results.every(r => r.ok) ? 0 : 1;
}

// ---------------------------------------------------------------- API helpers

/** gh as --gh-user (a login in gh's keyring) without a switch of the active account. The token stays in this process. */
function ghEnv() {
  const user = option("--gh-user");
  if (!user) return process.env;
  const token = spawnSync("gh", ["auth", "token", "-u", user], { encoding: "utf8" }).stdout.trim();
  check(token, `gh has no login for ${user}`);
  return { ...process.env, GH_TOKEN: token };
}

/** The agent key, from the same places as bin/emuly.mjs: --key-file, EMULY_KEY, the Windows user variable, ~/.config/emuly/key. */
function findKey() {
  const file = option("--key-file");
  if (file) return readFileSync(file, "utf8").trim();
  if (process.env.EMULY_KEY?.trim()) return process.env.EMULY_KEY.trim();
  if (process.platform === "win32") {
    const out = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "EMULY_KEY"], { encoding: "utf8" }).stdout ?? "";
    const match = /EMULY_KEY\s+REG_\w+\s+(\S+)/.exec(out);
    if (match) return match[1]!;
  }
  try { return readFileSync(join(homedir(), ".config", "emuly", "key"), "utf8").trim(); } catch {}
  console.error("No agent key. Set EMULY_KEY, save it in ~/.config/emuly/key, or pass --key-file <path>.");
  process.exit(2);
}

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const json = body !== undefined && !(body instanceof Uint8Array);
  return fetch(BASE + path, { method, headers: { Authorization: `Bearer ${KEY}`, ...(json ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : json ? JSON.stringify(body) : body as unknown as BodyInit });
}

async function api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Json> {
  for (let attempt = 0; ; attempt++) {
    const response = await call(method, path, body, headers);
    const text = await response.text();
    let value: Json = {};
    try { value = JSON.parse(text); } catch {}
    if (response.status === 504 && attempt < 3) { await sleep(Number(value.retry_after ?? 5) * 1000); continue; }
    if (!response.ok) throw new Error(`${method} ${path.split("?")[0]}: ${response.status} ${value.error ?? ""} ${value.message ?? text.slice(0, 120)}`);
    return value;
  }
}

async function pickPhone() {
  const list = await api("GET", "/v1/phones");
  const phones: Json[] = (list.phones ?? list.items ?? []).filter((p: Json) => p.state !== "deleted");
  const pick = phones.find(p => p.state === "running") ?? phones.find(p => p.state === "stopped");
  if (pick) return pick.id as string;
  check(flag("--create"), "no phone to reuse; run again with --create to make one (it uses Codespaces hours)");
  return (await api("POST", "/v1/phones", { idle_timeout_min: 30 })).id as string;
}

async function waitFor(id: string, what: "ready" | "stopped", timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const phone = await api("GET", `/v1/phones/${id}?wait_for=${what}&timeout_s=60`);
    if (phone.wait?.done) return phone;
    if (phone.wait?.failed) throw new Error(`${what} failed: state ${phone.state}, android ${phone.android_state}`);
    console.log(`    ${phone.boot?.stage ?? phone.state}, ${phone.boot?.elapsed_s ?? "?"} s`);
  }
  throw new Error(`not ${what} after ${timeoutMs / 60_000} min`);
}

async function finish(id: string, operation: string): Promise<Json> {
  const end = Date.now() + 10 * 60_000;
  for (;;) {
    const item = await api("GET", `/v1/phones/${id}/app-installs/${operation}`);
    if (["succeeded", "failed", "cancelled", "interrupted"].includes(item.stage)) return item;
    if (Date.now() > end) throw new Error(`still ${item.stage} after 10 min`);
    await sleep(1000);
  }
}

async function uploadApk(id: string, file: string) {
  const bytes = readFileSync(file);
  const name = file.split(/[\\/]/).pop()!;
  const operation = await api("POST", `/v1/phones/${id}/app-installs`, { source: "upload", key: randomUUID(), filename: name, totalBytes: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    await api("PUT", `/v1/phones/${id}/app-installs/${operation.id}/content`, new Uint8Array(chunk), {
      "content-type": "application/octet-stream", "x-upload-offset": String(offset), "x-chunk-sha256": createHash("sha256").update(chunk).digest("hex") });
  }
  await api("POST", `/v1/phones/${id}/app-installs/${operation.id}/complete`);
  return operation;
}

/** The download URL of the suggested build of an F-Droid package. */
async function fdroidUrl(packageId: string) {
  const response = await fetch(`https://f-droid.org/api/v1/packages/${packageId}`);
  check(response.ok, `F-Droid ${packageId}: ${response.status}`);
  const { suggestedVersionCode } = await response.json() as { suggestedVersionCode: number };
  return `https://f-droid.org/repo/${packageId}_${suggestedVersionCode}.apk`;
}

/** Saves the F-Droid build to .verify/phone/ once, for the upload step. */
async function fetchApk(packageId: string) {
  const url = await fdroidUrl(packageId);
  const file = fileURLToPath(new URL(url.split("/").pop()!, OUT));
  try { if (statSync(file).size > 0) return file; } catch {}
  const response = await fetch(url);
  check(response.ok, `download ${url}: ${response.status}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

await main();
