// POST /talkback: state around talkback.mjs (screen size, console link, log reader, one action at a time).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { EMULATOR_SERIAL, TALKBACK_RATE, talkbackRatePercent } from "./contracts.mjs";
import {
  ACTIONS, DISABLE_SCRIPT, ESPEAK_PACKAGE, PIPER_PACKAGE, STATE_SCRIPT, TALKBACK_PACKAGE,
  createConsole, gesture, logTime, onScript, play, readState, spokenText,
} from "./talkback.mjs";
import { HttpError } from "./routes.mjs";

export { PIPER_PACKAGE };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SPEECH_WAIT_MS = 1500;
/** After the first spoken line, wait this long for more lines of the same step. */
const SPEECH_TAIL_MS = 150;
const IDLE_MS = 10 * 60_000;

/**
 * Time budget of one "on". The server gives /talkback 60 s (lib/phone/phone-agent-api.ts). Past it
 * the agent gets a timeout, while this runner keeps working and blocks the next steps in its queue.
 * Measured on a new phone: Piper installs in about 10 s, eSpeak in about 10-15 s, the on script
 * takes about 12 s (up to 25 s when TalkBack makes its preferences file).
 */
const ON_BUDGET_MS = 58_000;
const ON_SCRIPT_MS = 25_000;
/**
 * How long "on" waits for the Piper install (measured: about 10 s). A longer install goes on in the
 * background. Worst case: 12 s Piper + 15 s eSpeak + 5 s voice data + 25 s script = 57 s.
 */
const PIPER_WAIT_MS = 12_000;

/**
 * onSpoken({at, text}) gets each spoken line as it comes, for the recording's subtitles (recording.mjs).
 * keepReading() is true while something (a recording) needs spoken lines without TalkBack steps:
 * the log reader then does not stop when idle.
 */
export function createTalkback({ adb, adbPath, espeakApk, piperApk, screenChanged, onSpoken = () => {}, keepReading = () => false }) {
  const consoleLink = createConsole();
  let queue = Promise.resolve(), isOn = false, size, reader, readerPid, idle, lastSpoken = null;
  /** Spoken text with the device time it was logged. Only TalkBack speech lines are kept. */
  let spoken = [];

  async function screen() {
    if (size) return size;
    const out = await adb(["shell", "wm", "size"], { timeout: 5000 });
    const match = /(?:Override|Physical) size: (\d+)x(\d+)/.exec(out.split("\n").reverse().join("\n"));
    if (!match) throw new HttpError(503, "Could not read the screen size.", false);
    return size = { width: Number(match[1]), height: Number(match[2]) };
  }

  function stopReader() { reader?.kill(); reader = undefined; readerPid = undefined; clearTimeout(idle); }
  /** Stop the reader after IDLE_MS with no step, unless a recording still needs the spoken lines. */
  function armIdle() {
    clearTimeout(idle);
    idle = setTimeout(() => (keepReading() ? armIdle() : stopReader()), IDLE_MS);
    idle.unref?.();
  }
  /** One logcat reader for TalkBack's process while TalkBack is in use. */
  async function startReader(pid) {
    armIdle();
    if (!pid) return;
    if (reader && readerPid === pid) return;
    reader?.kill();
    reader = undefined;
    // The phone clock can differ from this runner's clock (measured: about 1 s behind). Read it once.
    // -T <phone now>: only lines from now on ("-T 1" also sent the last old line, which can be a
    // spoken line of an earlier step). Each line's phone time (-v epoch) plus the offset is its time
    // on this runner's clock: the clock of `sent` in move() and of the recording.
    const before = Date.now();
    const phoneNow = Number((await adb(["shell", "date +%s.%N"], { timeout: 5000 })).trim()) * 1000;
    const known = Number.isFinite(phoneNow) && phoneNow > 0;
    const offset = known ? (before + Date.now()) / 2 - phoneNow : 0;
    const since = ((known ? phoneNow : Date.now()) / 1000).toFixed(3);
    if (reader) return;
    const child = spawn(adbPath, ["-s", EMULATOR_SERIAL, "logcat", "-v", "epoch", "-T", since, `--pid=${pid}`], { stdio: ["ignore", "pipe", "ignore"] });
    reader = child; readerPid = pid;
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", data => {
      const parts = (rest + data).split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) {
        const text = spokenText(part);
        if (!text) continue;
        const time = logTime(part);
        const line = { at: time === undefined ? Date.now() : Math.round(time + offset), text };
        spoken.push(line);
        onSpoken(line);
      }
      if (spoken.length > 400) spoken = spoken.slice(-200);
    });
    child.on("error", () => {});
    child.on("close", () => { if (reader === child) { reader = undefined; readerPid = undefined; } });
  }

  /** What TalkBack said after `since`: wait for the first line, then a short tail. */
  async function heard(since) {
    const end = since + SPEECH_WAIT_MS;
    let first;
    while (Date.now() < end) {
      first ??= spoken.find(s => s.at >= since)?.at;
      if (first && Date.now() >= first + SPEECH_TAIL_MS) break;
      await sleep(20);
    }
    const texts = spoken.filter(s => s.at >= since).map(s => s.text);
    if (texts.length) lastSpoken = texts.at(-1);
    return texts;
  }

  /**
   * eSpeak NG, the fallback when Piper is missing, failed or still installs. `left`: ms of the "on"
   * budget this step may use. Returns a note for the reply when TalkBack will be silent, else undefined.
   */
  async function ensureEspeak(left) {
    const VOICES = `/data/user_de/0/${ESPEAK_PACKAGE}/app_voices/espeak-ng-data/version`;
    const has = await adb(["shell", `pm path ${ESPEAK_PACKAGE} >/dev/null 2>&1 && echo yes || echo no`], { timeout: 5000 });
    if (has.trim() !== "yes") {
      if (!espeakApk || !existsSync(espeakApk)) return "eSpeak NG is not in this codespace, so TalkBack is silent. spoken still works.";
      try { await adb(["install", "-r", espeakApk], { timeout: Math.max(5000, left() - 5000) }); }
      catch { return "eSpeak NG did not install in time, so TalkBack is silent. spoken still works. Send off, then on, to try again."; }
    }
    await adb(["shell", `su 0 test -f ${VOICES} || { am start -W -n ${ESPEAK_PACKAGE}/.DownloadVoiceData >/dev/null 2>&1; for i in 1 2 3 4 5 6 7 8 9 10; do su 0 test -f ${VOICES} && break; sleep 0.5; done; dumpsys window | grep mCurrentFocus | grep -q DownloadVoiceData && input keyevent BACK; }; true`],
      { timeout: Math.max(2000, Math.min(20_000, left())) }).catch(() => {});
    return undefined;
  }

  /**
   * Piper state: "installed", "installing", "failed", "missing" (no APK in this codespace).
   * The install runs once per runner: a failed install is not tried again until the runner restarts,
   * so each later "on" goes straight to eSpeak. "on" waits up to PIPER_WAIT_MS; a longer install
   * goes on in the background, and eSpeak speaks until the next "on".
   */
  let piper = { state: undefined, started: 0, ms: undefined, work: undefined, reported: false };
  async function ensurePiper() {
    if (piper.state === "installing") return piper.work;
    if (piper.state === "failed") return;
    const has = await adb(["shell", `pm path ${PIPER_PACKAGE} >/dev/null 2>&1 && echo yes || echo no`], { timeout: 5000 });
    if (has.trim() === "yes") { piper.state = "installed"; return; }
    if (!piperApk || !existsSync(piperApk)) { piper.state = "missing"; return; }
    piper = { state: "installing", started: Date.now(), ms: undefined, work: undefined, reported: false };
    piper.work = adb(["install", "-r", piperApk], { timeout: 180_000 })
      .then(() => { piper.state = "installed"; }, () => { piper.state = "failed"; })
      .finally(() => { piper.ms = Date.now() - piper.started; });
    return piper.work;
  }
  /**
   * The voice part of a reply. `install` shows while Piper installs, and in the first "on" reply
   * after it ended (the server counts it once, lib/diagnostics/api-usage-route.ts).
   */
  function voice({ report = false } = {}) {
    const show = piper.started && (piper.state === "installing" || !piper.reported);
    if (show && report && piper.state !== "installing") piper.reported = true;
    const install = show ? { install: piper.state, ...(piper.ms !== undefined ? { install_ms: piper.ms } : { elapsed_ms: Date.now() - piper.started }) } : {};
    return { piper: piper.state ?? "unknown", ...install };
  }

  async function turnOn() {
    const start = Date.now();
    // Leave the on script its time; the voice steps get the rest of the budget.
    const left = () => start + ON_BUDGET_MS - ON_SCRIPT_MS - Date.now();
    // Piper first. eSpeak only when Piper is not ready, so most phones never get eSpeak.
    // Clear the wait once Piper answers, so a finished install leaves no 12 s timer behind.
    let piperWait;
    await Promise.race([ensurePiper(), new Promise(resolve => { piperWait = setTimeout(resolve, PIPER_WAIT_MS); })])
      .finally(() => clearTimeout(piperWait));
    let engineNote;
    if (piper.state !== "installed") {
      engineNote = await ensureEspeak(left);
      if (piper.state === "installing") engineNote ??= "The Piper voice is still installing. eSpeak speaks now. Send {\"action\":\"status\"}; when voice.piper is installed, send off, then on.";
      else engineNote ??= "The Piper voice is not available. eSpeak speaks.";
    }
    const out = await adb(["shell", `${onScript()}; sleep 1; echo pid=$(pidof ${TALKBACK_PACKAGE})`], { timeout: ON_SCRIPT_MS });
    // Labeled lines: a missing value (no preferences file, no pid) cannot shift the others.
    const field = name => out.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim() ?? "";
    const [level, engine, pid] = [field("level"), field("engine"), field("pid")];
    await startReader(/^\d+$/.test(pid) ? pid : undefined);
    isOn = true;
    return { on: true, speech_text: level === "1", engine: engine && engine !== "null" ? engine : null, voice: voice({ report: true }), ...(engineNote ? { engine_note: engineNote } : {}) };
  }

  async function turnOff() {
    await adb(["shell", DISABLE_SCRIPT], { timeout: 10_000 });
    isOn = false;
    stopReader();
    consoleLink.close();
    return { on: false };
  }

  async function status() {
    const state = readState(await adb(["shell", STATE_SCRIPT], { timeout: 5000 }));
    isOn = state.on;
    return { on: state.on, engine: state.engine, voice: voice(), rate: state.rate, last_spoken: lastSpoken };
  }

  /** The speech rate of every TTS voice. Piper and eSpeak obey it at once: no TalkBack restart. */
  async function setRate({ rate }) {
    const percent = talkbackRatePercent(rate);
    if (percent === undefined) throw new HttpError(400, `rate must be a number from ${TALKBACK_RATE.min} to ${TALKBACK_RATE.max}. 1 is normal.`, false);
    await adb(["shell", `settings put secure tts_default_rate ${percent}`], { timeout: 5000 });
    return { rate: percent / 100 };
  }

  /** A gesture (next, previous, activate, focus, ...) and what TalkBack said after it. */
  async function move({ action, x, y }) {
    const state = readState(await adb(["shell", STATE_SCRIPT], { timeout: 5000 }));
    isOn = state.on;
    if (!isOn) throw new HttpError(409, "TalkBack is off. Send {\"action\":\"on\"} first.", false);
    await startReader(state.pid);
    const screenSize = await screen();
    const point = action === "focus" ? { x: Number(x), y: Number(y) } : undefined;
    if (point && !(point.x >= 0 && point.x < screenSize.width && point.y >= 0 && point.y < screenSize.height)) {
      throw new HttpError(400, `x and y must be on the screen (${screenSize.width}x${screenSize.height}).`, false);
    }
    screenChanged();
    const sent = Date.now();
    await play(consoleLink, gesture(action, screenSize, point));
    screenChanged();
    const texts = await heard(sent);
    return { spoken: texts.length ? texts.join(" ") : null };
  }

  /** Each action that is not a gesture. status has no ms: it is a read. */
  const STEPS = { on: turnOn, off: turnOff, status, rate: setRate };

  async function act(body) {
    const { action } = body;
    if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${ACTIONS.join(", ")}.`, false);
    const start = Date.now();
    const result = await (STEPS[action] ?? move)(body);
    return { action, ...result, ...(action === "status" ? {} : { ms: Date.now() - start }) };
  }

  return {
    run(body = {}) {
      const work = queue.then(() => act(body));
      queue = work.catch(() => {});
      return work.catch(error => {
        if (error instanceof HttpError) throw error;
        consoleLink.close();
        // The first line only: an adb error message also holds the whole shell script.
        throw new HttpError(503, `TalkBack step failed: ${String(error?.message ?? error).split("\n")[0].slice(0, 300)}`, "unknown");
      });
    },
    /** True when the last TalkBack step saw TalkBack on. The /adb reply passes it on for the tap hint. */
    isOn: () => isOn,
    /** A new emulator: the console and the screen size may change. */
    reset() { consoleLink.close(); stopReader(); size = undefined; isOn = false; },
  };
}
