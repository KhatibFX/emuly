// GET /ui: the screen's UI tree as short JSON. parseUi() makes it. createUiReader() is the slow way, with
// `uiautomator dump`, for when the fast reader (ui-live.mjs) cannot run.
//
// The first dump after a screen change often fails with "null root node": the window is not
// ready yet (an animation or an app start). dumpUi() retries a few times with short waits, so
// the agent gets a tree in one call, or one clear error with a hint.
//
// parseUi() keeps only nodes an agent can use (text, a description, an id, or an action such as
// clickable), with the tap point at the centre of each node. ?all=1 keeps every node.
//
// TODO: reuse the last tree when the screen did not change since the last dump (compare a cheap
// frame hash first). This saves one `uiautomator dump` (about 1 s) for each tap on an @e ref.

export const UI_TRY_DELAYS_MS = [300, 700, 1200];
// The phone link gives the runner 20 s. Stop retrying before that.
export const UI_BUDGET_MS = 14_000;
/** Chrome needs about 0.2 s to give its web page again. */
const WEB_WAKE_MS = 500;
/** Chrome turns an empty web page off this long after wakeWeb() (5 s, and some room). */
const WEB_OFF_MS = 5_600;
/** Do that inside one read only when the read is this young. */
const WEB_RESTART_BEFORE_MS = 7_000;
const DUMP_TIMEOUT_MS = 8_000;

export class UiError extends Error {
  constructor(status, code, message, reason) { super(message); this.status = status; this.code = code; this.reason = reason; }
}

/**
 * Why a dump gave no tree, as a short code for the agent and the diagnostics.
 * adb_dump: an /adb call ran its own uiautomator at the same time (two dumps break each other).
 */
export function uiFailureReason(output, adbDump = false) {
  if (adbDump) return "adb_dump";
  if (/null root node/i.test(output)) return "null_root";
  if (/already registered|UiAutomationService/i.test(output)) return "busy";
  if (/timed out/.test(output)) return "timeout";
  return "no_tree";
}

const REASON_TEXT = {
  adb_dump: "an adb uiautomator command ran at the same time (do not dump the UI through /adb, use only GET /ui)",
  null_root: "uiautomator found no window (null root node)",
  busy: "another tool holds UiAutomation",
  timeout: "uiautomator timed out",
  no_tree: "uiautomator returned no UI tree",
  keyboard: "Android did not say where the keyboard is",
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const decode = value => value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) => {
  if (name[0] === "#") {
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  }
  return ENTITIES[name] ?? whole;
});

function attributes(tag) {
  const result = {};
  // XML allows both quote styles. Android writes text='a"b' when the value has a double quote.
  for (const [, name, double, single] of tag.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)) result[name] = decode(double ?? single);
  return result;
}

/**
 * The display size from `wm size`, turned for the tree's rotation, or null. An override wins. The root
 * node cannot give it: for a dialog, the root is only as large as the dialog.
 */
export function displaySize(output, rotation) {
  const match = /Override size:\s*(\d+)x(\d+)/.exec(output) ?? /Physical size:\s*(\d+)x(\d+)/.exec(output);
  const width = Number(match?.[1]), height = Number(match?.[2]);
  if (!(width > 0 && height > 0)) return null;
  return rotation % 2 ? { width: height, height: width } : { width, height };
}

const FLAGS = [["clickable", "clickable"], ["long-clickable", "long_clickable"], ["scrollable", "scrollable"],
  ["checkable", "checkable"], ["checked", "checked"], ["selected", "selected"], ["focused", "focused"], ["password", "password"]];

const boundsOf = text => /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(text ?? "")?.slice(1).map(Number);

/**
 * The part of an app's box that the keyboard does not cover, or null. A tap on a covered part presses a
 * key. Android drops most covered nodes itself, but not all: the launcher's search results stay.
 */
function outsideKeyboard([left, top, right, bottom], [kLeft, kTop, kRight, kBottom]) {
  if (right <= kLeft || left >= kRight || bottom <= kTop || top >= kBottom) return [left, top, right, bottom];
  // A keyboard that is narrower than the box (a floating one) leaves it as it is: the keys are on top.
  if (left < kLeft || right > kRight) return [left, top, right, bottom];
  if (top < kTop) return [left, top, right, kTop];
  return bottom > kBottom ? [left, kBottom, right, bottom] : null;
}

/**
 * The area of the open keyboard from `dumpsys window windows`, null when none is open, or undefined when the
 * output does not say. Do not use mInputShown: it can be true with no keyboard on the screen.
 */
export function keyboardArea(output) {
  const windows = String(output).split(/^ *Window #\d+ /m).slice(1);
  if (!windows.length) return undefined;
  const open = windows.find(text => /^Window\{\S+ \S+ InputMethod\}/.test(text) && !/^ *isVisible=false/m.test(text));
  if (!open) return null;
  const region = /^ *touchable region=SkRegion\((.*)\)\s*$/m.exec(open)?.[1];
  if (region === undefined) return undefined;
  const boxes = [...region.matchAll(/\((-?\d+),(-?\d+),(-?\d+),(-?\d+)\)/g)].map(match => match.slice(1).map(Number));
  if (!boxes.length) return region ? undefined : null;
  return [0, 1, 2, 3].map(side => Math[side < 2 ? "min" : "max"](...boxes.map(box => box[side])));
}

/**
 * Did Chrome turn its web page off for accessibility? Then only its empty frame is left. Chrome does this 5 s after
 * a page is shown again, because it does not count UiAutomation as an accessibility service, and reads do not
 * turn it on again (seen in Chrome 133). A page that just opened looks the same for a moment.
 * @param {string} xml
 */
export const webAsleep = xml => xml.includes(':id/compositor_view_holder"') && (xml.match(/<node\b[^>]*(?:\/>|><\/node>)/g) ?? [])
  .some(tag => / resource-id=""/.test(tag) && / class="android\.widget\.FrameLayout"/.test(tag) && / content-desc="[^"]/.test(tag));

/**
 * Is Chrome's web page there, but with nothing in it? After a wakeWeb(), Chrome sometimes stays like this, also when
 * the page has buttons. A second wakeWeb() makes Chrome turn the page off 5 s later, and the next one fills it.
 * A page that is really empty looks the same.
 * @param {string} xml
 */
export const webEmpty = xml => xml.includes(':id/compositor_view_holder"') && /<node\b[^>]* class="android\.webkit\.WebView"[^>]*(?:\/>|><\/node>)/.test(xml);

/**
 * Turn it on again: Chrome looks at its accessibility state when this setting changes. Android and the apps do
 * not use its value (the real one is in the "secure" table). For a page that is not asleep, it starts the 5 s. One change and no delete after it, because the second change can also start the 5 s.
 */
export const wakeWeb = (adb, value = Date.now()) => adb(["shell", `settings put system touch_exploration_enabled ${value}`], { timeout: 5000 });

/**
 * The nodes of an open keyboard come last, so they are on top of the app.
 * @param {string} xml the output of `uiautomator dump`, or of UiReader.java, which adds <keyboard bounds="...">
 * @param {{ all?: boolean, keyboard?: number[] | null, keys?: boolean }} options keyboard: its area, when the XML does not
 * have it. keys: false leaves out its keys. all: every node, also behind the keyboard
 */
export function parseUi(xml, { all = false, keyboard: area, keys = true } = {}) {
  const start = xml.indexOf("<hierarchy");
  if (start < 0) return null;
  const rotation = Number(attributes(xml.slice(start, xml.indexOf(">", start)))?.rotation ?? 0);
  const nodes = [];
  const keysAt = xml.indexOf("<keyboard ", start);
  const keyboard = keysAt < 0 ? area : boundsOf(attributes(xml.slice(keysAt, xml.indexOf(">", keysAt))).bounds);
  let packageName = null, key;
  for (const match of xml.slice(start).matchAll(/<node\b[^>]*>/g)) {
    const a = attributes(match[0]);
    let bounds = boundsOf(a.bounds);
    const inKeyboard = keysAt >= 0 && keyboard && start + match.index > keysAt;
    if (inKeyboard && !keys) break;
    if (bounds && keyboard && !inKeyboard && !all) bounds = outsideKeyboard(bounds, keyboard);
    if (!bounds) continue;
    packageName ??= a.package || null;
    const flags = FLAGS.filter(([name]) => a[name] === "true").map(([, flag]) => flag);
    if (a.enabled === "false") flags.push("disabled");
    const visible = bounds[2] > bounds[0] && bounds[3] > bounds[1];
    const useful = a.text || a["content-desc"] || a["resource-id"] || flags.some(flag => flag !== "disabled");
    if (!all && (!visible || !useful)) continue;
    if (inKeyboard) {
      // The small "1" in the corner of the "q" key is not a key: a tap there types "q".
      const action = flags.some(flag => flag === "clickable" || flag === "long_clickable");
      if (!all && !action && key && bounds[0] >= key[0] && bounds[1] >= key[1] && bounds[2] <= key[2] && bounds[3] <= key[3]) continue;
      if (action && (a.text || a["content-desc"])) key = bounds;
    }
    nodes.push({
      // A password never leaves the phone as text. The flag says what the field is.
      ...(a.text && a.password !== "true" ? { text: a.text } : {}),
      ...(a["content-desc"] ? { desc: a["content-desc"] } : {}),
      ...(a["resource-id"] ? { id: a["resource-id"] } : {}),
      class: (a.class ?? "").replace(/^android\.(widget|view)\./, ""),
      bounds,
      tap: [Math.round((bounds[0] + bounds[2]) / 2), Math.round((bounds[1] + bounds[3]) / 2)],
      ...(flags.length ? { flags } : {}),
    });
  }
  return { package: packageName, rotation, count: nodes.length, nodes };
}

/**
 * Dump and parse with retries. adb(args, { timeout }) resolves to stdout or rejects with
 * { stdout, stderr }. One dump at a time: two uiautomator processes break each other.
 */
export function createUiReader({ adb, adbDumping = () => false, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  delays = UI_TRY_DELAYS_MS, budgetMs = UI_BUDGET_MS }) {
  let queue = Promise.resolve();

  async function attempt() {
    try { return String(await adb(["exec-out", "uiautomator", "dump", "/dev/tty"], { timeout: DUMP_TIMEOUT_MS })); }
    catch (error) { return `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.killed ? "timed out" : ""}`; }
  }

  async function screenSize() {
    try { return String(await adb(["shell", "wm", "size"], { timeout: 5000 })); }
    catch { return ""; } // The tree still works without the size.
  }

  async function keyboardNow() {
    try { return keyboardArea(await adb(["shell", "dumpsys window windows"], { timeout: 5000 })); }
    catch { return undefined; }
  }

  // When this fails, the tree has no web page.
  const wake = () => wakeWeb(adb, now()).catch(() => {});

  /** The dump after a wakeWeb(), or the old one when it fails. */
  async function woke(old) {
    await wake();
    await sleep(WEB_WAKE_MS);
    const again = await attempt();
    return parseUi(again) ? again : old;
  }

  /** keyboard: leave out what the open keyboard covers. `uiautomator dump` does not know about it. */
  async function read({ all = false, keyboard = false } = {}) {
    const started = now();
    const size = screenSize();
    let last = "", tries = 0, adbDump = false, woken = false;
    for (;;) {
      tries++;
      adbDump ||= adbDumping();
      last = await attempt();
      adbDump ||= adbDumping();
      if (!woken && webAsleep(last)) {
        woken = true;
        last = await woke(last);
        if (webEmpty(last) && now() - started < WEB_RESTART_BEFORE_MS) {
          await wake();
          await sleep(WEB_OFF_MS);
          last = await woke(last);
        }
      } else if (!woken && webEmpty(last)) { woken = true; await wake(); } // The next read finds it asleep.
      let tree = parseUi(last, { all });
      if (tree && keyboard && !all) {
        // Ask after the dump, which can take seconds: a tap meets the keyboard of now.
        const area = await keyboardNow();
        // No elements are better than one that presses a key.
        if (area === undefined) throw new UiError(503, "ui_unavailable", `No UI tree: ${REASON_TEXT.keyboard}. Wait 1 s and retry.`, "keyboard");
        if (area) tree = parseUi(last, { keyboard: area });
      }
      if (tree) return { ...tree, ...displaySize(await size, tree.rotation), tries, ms: now() - started };
      const delay = delays[tries - 1];
      if (delay === undefined || now() - started + delay > budgetMs) break;
      await sleep(delay);
    }
    const reason = uiFailureReason(last, adbDump);
    console.log(`[ui] failed tries=${tries} reason=${reason}`);
    throw new UiError(503, "ui_unavailable", `No UI tree after ${tries} tries: ${REASON_TEXT[reason]}. The screen may still be changing ` +
      "(an animation, an app start or a dialog). Wait 1 s and retry. If agent-device or another UiAutomation tool runs, " +
      "stop it first. GET /screenshot works in every case.", reason);
  }

  return { read: options => { const run = queue.then(() => read(options)); queue = run.catch(() => {}); return run; } };
}
