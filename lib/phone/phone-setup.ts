import "server-only";
import { isCodespaceName } from "../shared/codespace-name.ts";
import { redactSecrets } from "../shared/redact.ts";
import { PORTS, RUNNER_VERSION, runnerHost } from "../../phone/runner/contracts.mjs";
import { DEFAULT_DEVICE_PRESET, deviceEnv } from "../shared/device-presets.ts";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { codespaceExec } from "../github/codespace-tunnel.ts";
import { directKeyFile, runnerKeyFingerprint, runnerSecret } from "./direct-ticket.ts";
import { AGENT_DEVICE_VERSION } from "../agent-device-version.ts";
import { collectProgress, measure, progressCursor, diagnosticHealth, diagnosticOperation } from "../diagnostics/diagnostics.ts";
import { validateStep, type Step } from "../diagnostics/diagnostic-contract.ts";
import type { RunnerHealth } from "./runner-update.ts";
import { runnerEventsBypass, runnerEventsFile } from "./runner-events.ts";
import { env } from "../env.ts";
// Must match the version that phone/runner/runner.mjs reports in GET /health.
export { RUNNER_VERSION };

/** Files copied into each codespace, relative to `phone/` in this repository. */
export const FILES = ["scripts/progress.sh", "scripts/node-path.sh", "scripts/read-progress.py", "scripts/bounded-log.py", "scripts/preload.py", "scripts/setup.sh", "scripts/boot.sh", "scripts/stop.sh", "scripts/start-runner.sh", "scripts/autostart.sh", "runner/runner.mjs", "runner/agent-device-proxy.mjs", "runner/apps.mjs", "runner/apps-protocol.mjs", "runner/adb-protocol.mjs", "runner/adb-replay.mjs", "runner/routes.mjs", "runner/apk-download.mjs", "runner/safe-download.mjs", "runner/file-fetch.mjs", "runner/scrcpy.mjs", "runner/scrcpy-hub.mjs", "runner/scrcpy-protocol.mjs", "runner/paste-text.mjs", "runner/recording.mjs", "runner/grid.mjs", "runner/ui-tree.mjs", "runner/ui-session.mjs", "runner/ui-live.mjs", "runner/ui-reader-jar.mjs", "runner/talkback.mjs", "runner/talkback-route.mjs", "runner/mp4-mux.mjs", "runner/links.mjs", "runner/links-protocol.mjs", "runner/direct-ticket.mjs", "runner/direct-server.mjs", "runner/events.mjs", "runner/latest-queue.mjs", "runner/install-notifier.mjs", "runner/links-notifier.mjs", "runner/runner-key.mjs", "runner/egress.mjs", "runner/egress-dns.mjs", "runner/ip-policy.mjs", "runner/system-write.mjs", "runner/host-info.mjs", "runner/contracts.mjs", "scripts/ports.sh", "scripts/env.sh", "scripts/launch-setup.sh"];

/** The pinned version reaches shell scripts, so refuse anything that is not a plain release version. */
function agentDeviceExport() {
  if (!/^\d+\.\d+\.\d+$/.test(AGENT_DEVICE_VERSION)) throw new Error("Invalid AGENT_DEVICE_VERSION");
  return `export AGENT_DEVICE_VERSION=${AGENT_DEVICE_VERSION}`;
}

/**
 * A short hash of every uploaded file. The runner reports it in /health, so the server can
 * tell that a runner started by autostart.sh runs the scripts of this server version.
 */
export function scriptsVersion() {
  const root = join(process.cwd(), "phone");
  const hash = createHash("sha256");
  for (const file of FILES) hash.update(file).update("\0").update(readFileSync(join(/* turbopackIgnore: true */ root, file), "utf8").replace(/\r\n/g, "\n"));
  return hash.digest("hex").slice(0, 16);
}

const QUICK_CHECK_PAUSE_MS = 2_000;

export class PhoneSetupError extends Error {}
export type SetupStatus = "ready" | "working";
export type SetupResult = { state: SetupStatus | "failed"; cursor: number; progress: Step[]; freshness: "observed" | "unavailable" };

/** Runs in the codespace in the background, so no connection stays open while Android installs. */
const RUN = `#!/usr/bin/env bash
builtin cd "$HOME/emuly"
source scripts/progress.sh
# issue #15 P3: warm the emulator while setup runs; POST /boot joins the boot.
if [ -d "$HOME/.android/avd/t.avd" ] && [ -x /opt/android-sdk/emulator/emulator ]; then
  nohup setsid bash scripts/boot.sh cold > early-boot.log 2>&1 < /dev/null &
fi
if bash scripts/setup.sh && bash scripts/start-runner.sh; then
  ph_begin runner_health
  for i in $(seq 1 60); do curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health >/dev/null 2>&1 && { ph_end; touch .setup-done; exit 0; }; sleep 1; done
  ph_end failed timeout
fi
touch .failed
`;

/**
 * One short check-or-start step. It prints EMULY_READY when the runner answers,
 * EMULY_WORKING while setup runs (and starts setup when nothing runs), and
 * exits 1 with a fixed failure marker after a failed run, allowing a later retry.
 */
export function setupScript(cursor = 0, preset = DEFAULT_DEVICE_PRESET, directKey?: string, eventsFile?: string, runnerKey?: string, playStore = false) {
  const root = join(process.cwd(), "phone");
  // Windows checkouts and editors can add CRLF; bash on the codespace rejects it.
  const files: [string, string][] = [...FILES.map(file => [file, Buffer.from(readFileSync(join(/* turbopackIgnore: true */ root, file), "utf8").replace(/\r\n/g, "\n")).toString("base64")] as [string, string]),
    ["runner/ws.cjs", readFileSync(join(process.cwd(), "node_modules/next/dist/compiled/ws/index.js")).toString("base64")],
    ["runner/ws.LICENSE", readFileSync(join(process.cwd(), "node_modules/next/dist/compiled/ws/LICENSE")).toString("base64")],
    ["device.env", Buffer.from(deviceEnv(preset, playStore)).toString("base64")],
    ["run.sh", Buffer.from(RUN.replace('builtin cd', `export EMULY_DIAGNOSTICS=${diagnosticOperation() ? "1" : "0"}\nexport PH_OPERATION_ID=${diagnosticOperation() ?? "disabled"}\n${agentDeviceExport()}\nbuiltin cd`)).toString("base64")]];
  const writes = files.map(([file, body]) => `mkdir -p "$(dirname "${file}")"\necho '${body}' | base64 -d > "${file}"`);
  const hash = scriptsVersion();
  writes.push(`echo '${hash}' > .scripts-version`);
  // A plain shell, not a login shell: the image's rvm profile fails under bash and kills the run.
  // Node comes from the image's nvm, which the profile would add to PATH.
  return `export PATH="/usr/local/share/nvm/current/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
mkdir -p "$HOME/emuly" && builtin cd "$HOME/emuly"
${diagnosticOperation() ? `if [ -f scripts/read-progress.py ]; then python3 scripts/read-progress.py ${diagnosticOperation()} ${Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0}; fi` : ""}
${directKey ? `# The direct port key goes only through this private SSH input. The runner reads it every 5 s.
(umask 077 && echo '${Buffer.from(directKey).toString("base64")}' | base64 -d > .direct-key.next && mv -f .direct-key.next .direct-key)` : "rm -f .direct-key"}
${eventsFile ? `# Push events (runner/events.mjs): the Emuly URL and the phone key, through this private SSH input.
(umask 077 && echo '${Buffer.from(eventsFile).toString("base64")}' | base64 -d > .events.next && mv -f .events.next .events)` : "rm -f .events"}
${runnerKey ? `# The runner key (runner/runner-key.mjs) goes only through this private SSH input. The runner reads it every 5 s.
(umask 077 && echo '${Buffer.from(runnerKey).toString("base64")}' | base64 -d > .runner-key.next && mv -f .runner-key.next .runner-key)` : "rm -f .runner-key"}
# Current means the same runner version and the same file hash. A changed file without a
# version change still replaces the runner.
emuly_current() {
  health=$(curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health 2>/dev/null) || return 1
  printf '%s' "$health" | grep -q '"version":${RUNNER_VERSION}[,}]' && printf '%s' "$health" | grep -q '"scripts":"${hash}"'
}
if emuly_current; then echo EMULY_READY; exit 0; fi
# A runner from an older build answers health but must be replaced before files are uploaded.
if curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health >/dev/null 2>&1; then
  pkill -f "node runner/runner.mjs" 2>/dev/null || true
  if [ -f .pid ]; then kill "$(cat .pid)" 2>/dev/null || true; fi
  rm -f .pid
  for i in $(seq 1 10); do curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health >/dev/null 2>&1 || break; sleep 1; done
  # A runner that pkill did not match (another command line) still holds the port: stop it by its port.
  if curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health >/dev/null 2>&1; then
    for p in $(ss -ltnpH "sport = :${PORTS.RUNNER}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u); do kill "$p" 2>/dev/null || true; done
    for i in $(seq 1 5); do curl -fsS http://127.0.0.1:${PORTS.RUNNER}/health >/dev/null 2>&1 || break; sleep 1; done
  fi
fi
# Why the runner is not current: the version and hash it reports. No secrets: health holds none of these.
emuly_reason() {
  h=$(curl -fsS -m 3 http://127.0.0.1:${PORTS.RUNNER}/health 2>/dev/null | grep -oE '"(version|scripts)":("[^"]*"|[0-9]+)' | tr '\\n' ' ')
  echo "EMULY_REASON $1 health=[$h] want_version=${RUNNER_VERSION} want_scripts=${hash} runners=$(pgrep -fc 'runner/runner.mjs')"
}
if [ -f .failed ]; then rm -f .failed .pid; echo EMULY_FAILED; exit 1; fi
# Wait up to 75 s, below the 90 s tunnel timeout, so this call can report readiness.
emuly_wait() {
  [ -f .pid ] && kill -0 "$(cat .pid)" 2>/dev/null || return 0
  for i in $(seq 1 75); do
    if [ -f .failed ]; then rm -f .failed .pid; echo EMULY_FAILED; exit 1; fi
    if emuly_current; then echo EMULY_READY; exit 0; fi
    if ! kill -0 "$(cat .pid)" 2>/dev/null; then
      # Setup ended. Check once more: a runner that came up at the end is ready.
      if emuly_current; then echo EMULY_READY; exit 0; fi
      # After this server's own launch, an ended setup with no current runner is a failure, not "working".
      # Remove .failed too: run.sh may write it just after the check above, and the next call must not report it again.
      if [ "$1" = final ]; then emuly_reason ended; rm -f .pid .failed; echo EMULY_FAILED; exit 1; fi
      return 0
    fi
    sleep 1
  done
  emuly_reason waiting; echo EMULY_WORKING; exit 0
}
emuly_wait
${writes[0]}
export EMULY_DIAGNOSTICS=${diagnosticOperation() ? "1" : "0"}
export PH_OPERATION_ID=${diagnosticOperation() ?? "disabled"}
${agentDeviceExport()}
source scripts/progress.sh
ph_begin setup_upload
${writes.slice(1).join("\n")}
ph_end
chmod +x scripts/*.sh run.sh
ph_begin setup_launch
source scripts/launch-setup.sh
ph_end
emuly_wait final
# Reached only when emuly_wait returns at once: launch-setup.sh left no live .pid to wait on.
emuly_reason launched
echo EMULY_WORKING
`;
}

/** Checks or starts phone setup over the codespace tunnel, as the phone's owner. Each call takes seconds. */
export function createPhoneSetup({ token, exec = codespaceExec }: {
  token: (userId: number) => Promise<string>;
  exec?: typeof codespaceExec;
}) {
  async function ingest(output: string): Promise<Omit<SetupResult, "state">> {
    const progress = output.split("\n").find(line => line.startsWith("EMULY_PROGRESS="));
    if (progress) {
      try {
        const batch = JSON.parse(progress.slice("EMULY_PROGRESS=".length));
        await collectProgress(batch);
        if (batch && Number.isSafeInteger(batch.cursor) && batch.cursor >= 0 && batch.cursor <= 1048576
          && Array.isArray(batch.records) && batch.records.length <= 32) return {
          cursor: batch.cursor, progress: batch.records.flatMap((r: unknown) => {
            const record = validateStep(r);
            return record && ["setup", "boot", "runner"].includes(record.producer) ? [record] : [];
          }), freshness: "observed",
        };
      }
      catch { diagnosticHealth.collectorFailures++; }
    } else if (diagnosticOperation()) diagnosticHealth.collectorFailures++;
    return { cursor: await progressCursor(), progress: [], freshness: "unavailable" };
  }
  async function collect(userId: number, codespaceName: string) {
    const operationId = diagnosticOperation();
    if (!operationId || process.env.EMULY_DIAGNOSTICS !== "1") return;
    try {
      const secret = await token(userId);
      const result = await exec({ token: secret, codespaceName, command: "bash --noprofile --norc -s",
        stdin: `python3 "$HOME/emuly/scripts/read-progress.py" ${operationId} ${(await progressCursor())}\n`, timeoutMs: 90000, outputLimit: 32768 });
      await ingest(result.output);
    } catch { diagnosticHealth.collectorFailures++; }
  }
  /**
   * Asks the runner directly through GitHub's port forward, without SSH. True when a runner
   * that autostart.sh started already answers with this server's scripts.
   */
  async function quickCheck(userId: number, codespaceName: string, waitMs = 0,
    pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))) {
    if (!isCodespaceName(codespaceName)) return false;
    // On a wake, autostart.sh starts the runner a few seconds after the codespace is Available.
    // Ask again for waitMs before setup falls back to SSH (measured 2026-11-14: one early ask missed it).
    const until = Date.now() + waitMs;
    for (;;) {
      if (await askHealth(userId, codespaceName)) return true;
      if (Date.now() + QUICK_CHECK_PAUSE_MS > until) return false;
      await pause(QUICK_CHECK_PAUSE_MS);
    }
  }
  async function askHealth(userId: number, codespaceName: string) {
    const health = await readHealth(userId, codespaceName);
    // A changed EMULY_DIRECT_SECRET leaves the old key on disk; a mismatch sends setup over SSH, which writes the new one.
    // A newer runner counts as ready: an old deploy (such as the VM scheduler before its redeploy) never installs its older runner.
    return health?.ok === true && typeof health.version === "number"
      && (health.version > RUNNER_VERSION || (health.version === RUNNER_VERSION && health.scripts === scriptsVersion()))
      && (health.key ?? null) === runnerKeyFingerprint(runnerSecret(codespaceName));
  }
  /** The runner's GET /health through GitHub's port forward, or null when it does not answer. */
  async function readHealth(userId: number, codespaceName: string): Promise<RunnerHealth | null> {
    if (!isCodespaceName(codespaceName)) return null;
    try {
      const secret = await token(userId);
      const response = await fetch(`https://${runnerHost(codespaceName, PORTS.RUNNER)}/health`, { headers: { "X-Github-Token": secret },
        redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) { await response.body?.cancel(); return null; }
      const health = await response.json();
      return health && typeof health === "object" ? health as RunnerHealth : null;
    } catch { return null; }
  }
  return Object.assign(async function setupPhone(userId: number, codespaceName: string, preset = DEFAULT_DEVICE_PRESET, playStore = false): Promise<SetupResult> {
    const secret = await measure("credential_lookup", () => token(userId));
    const runnerKey = runnerSecret(codespaceName);
    const events = runnerEventsFile(codespaceName, { baseUrl: process.env.EMULY_BASE_URL, secret: env.tokenKeys[0], bypass: runnerEventsBypass() });
    let result;
    try {
      result = await exec({ token: secret, codespaceName, command: "bash --noprofile --norc -s", stdin: setupScript(await progressCursor(), preset, directKeyFile(codespaceName), events, runnerKey, playStore), timeoutMs: 90_000, outputLimit: 32768 });
    } catch (error) {
      throw new PhoneSetupError("Could not reach the codespace. Emuly will retry setup.");
    }
    const directKey = directKeyFile(codespaceName)?.split("\n")[0];
    const eventsKey = events?.split("\n")[1];
    const output = redactSecrets(result.output, [secret, directKey, eventsKey, runnerKey]);
    const progress = await ingest(output);
    // Why setup is not ready yet (version and hash only), so a stuck setup names its cause in the logs.
    const reason = output.split("\n").find(line => line.startsWith("EMULY_REASON "));
    if (reason && !output.includes("EMULY_READY")) console.warn(`[setup] ${codespaceName} ${reason.slice(13, 240).replace(/[^\w .:=\[\]"-]/g, "_")}`);
    if (result.code === 0 && output.includes("EMULY_READY")) return { state: "ready", ...progress };
    if (result.code === 0 && output.includes("EMULY_WORKING")) return { state: "working", ...progress };
    return { state: "failed", ...progress };
  }, { collect, quickCheck, readHealth });
}
