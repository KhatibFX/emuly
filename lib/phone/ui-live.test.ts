import assert from "node:assert/strict";
import test from "node:test";
import { createLiveUi, usesUiAutomation } from "../../phone/runner/ui-live.mjs";

const node = (text: string, extra = "") => `<node index="0" ${extra} text="${text}" class="android.widget.TextView" package="a" visible-to-user="true" enabled="true" bounds="[0,0][100,100]" />`;
const screen = (text: string) => `<hierarchy rotation="0">${text && node(text)}</hierarchy>`;

/** A phone with a clock that moves only in sleep(). `at(ms)` is the screen at that time. */
function phone(at: (ms: number) => string, more: { inputAt?: () => number } = {}) {
  const state = { now: 1, services: "null", opened: 0, closed: 0, dumps: 0, dumpOptions: undefined as unknown, failOpen: false, reads: 0, busyUntil: 0, videoAt: undefined as number | undefined, session: undefined as undefined | { closed: boolean; read: () => Promise<{ width: number; height: number; xml: string }> } };
  const live = createLiveUi({ ...more, now: () => state.now, sleep: async (ms: number) => { state.now += ms; },
    adb: async () => `${state.services}\n`, videoAt: () => state.videoAt,
    dump: async (options?: unknown) => { state.dumps++; state.dumpOptions = options; return { package: "a", rotation: 0, count: 0, nodes: [], width: 100, height: 200 }; },
    open: async () => {
      if (state.failOpen) throw new Error("no helper");
      state.opened++;
      const session = { closed: false, read: async () => { state.reads++; if (state.now < state.busyUntil) throw Object.assign(new Error("busy"), { busy: true }); if (session.closed) throw new Error("stopped"); return { width: 100, height: 200, xml: screen(at(state.now)) }; },
        close: async () => { session.closed = true; state.closed++; } };
      state.session = session;
      return session;
    } });
  return { live, state };
}
const text = (tree: { nodes?: { text?: string }[] }) => tree.nodes?.[0]?.text;

test("a read after a tap skips the old screen, the moving one and the empty one, and gives the still screen", async () => {
  const { live, state } = phone(ms => ms < 500 ? "old" : ms < 700 ? `moving ${ms}` : ms < 1000 ? "" : "new");
  const first = await live.read();
  assert.equal(text(first), "old");
  const next = await live.read({ seen: first.version, waitMs: 2000 });
  assert.equal(text(next), "new");
  assert.ok(state.now < 1500, `took ${state.now} ms`);
  const same = await live.read({ seen: next.version, waitMs: 2000 });
  assert.deepEqual(same, { version: next.version, unchanged: true });
  assert.equal(state.opened, 1);
  await live.close();
});

test("a screen that never stops still gives a tree", async () => {
  const { live, state } = phone(ms => `timer ${ms}`);
  assert.match(text(await live.read())!, /^timer/);
  assert.ok(state.now < 1600, `took ${state.now} ms`);
  await live.close();
});

test("the reader makes room for TalkBack, other UiAutomation tools and agent-device", async () => {
  const { live, state } = phone(() => "a");
  await live.read();
  await live.hold(async () => { assert.equal(state.session!.closed, true); });
  await live.read();
  assert.equal(state.opened, 2);
  state.services = "com.google.android.marvin.talkback/.TalkBackService";
  await assert.rejects(live.read(), { status: 503, reason: "accessibility" });
  assert.equal(state.session!.closed, true);
  state.services = "";
  await live.read();
  await live.pause();
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  state.now += 20_000;
  await live.read();
  state.session!.closed = true; // Another tool took the connection.
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  assert.equal(state.dumps, 0);
  await live.close();
});

test("a still screen gets one read in a long wait, so another tool can connect; a video frame starts them again", async () => {
  const { live, state } = phone(ms => ms < 12_000 ? "a" : "b");
  state.videoAt = 1;
  const { version } = await live.read();
  state.now = 4000;
  const reads = state.reads;
  assert.deepEqual(await live.read({ seen: version, waitMs: 5000 }), { version, unchanged: true });
  assert.equal(state.reads, reads + 1);
  state.now = 12_000; state.videoAt = 12_000;
  assert.equal(text(await live.read({ seen: version, waitMs: 8000 })), "b");
  state.busyUntil = Infinity;
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  state.busyUntil = 0;
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  assert.equal(state.dumps, 0);
  await live.close();
});

test("video frames of the same picture do not keep the reader busy; a change or an input makes it fast again", async () => {
  let shown = "a";
  const { live, state } = phone(() => shown);
  // Each read makes frames, as on a real phone. Infinity: there is always a newer frame than the last read.
  state.videoAt = Infinity;
  const { version } = await live.read();
  const readsIn = async (waits: number) => { const from = state.reads; for (let i = 0; i < waits; i++) { assert.deepEqual(await live.read({ seen: version, waitMs: 8000 }), { version, unchanged: true }); state.now += 700; } return state.reads - from; };
  await readsIn(1);
  assert.ok(await readsIn(4) <= 12, "at most 3 reads in each 8 s");
  shown = "b";
  const changed = await live.read({ seen: version, waitMs: 8000 });
  assert.equal(text(changed), "b");
  // After an input the waits are short, and the gaps start small again.
  await live.read({ seen: changed.version, waitMs: 2000 });
  const from = state.reads, start = state.now;
  await live.read({ seen: changed.version, waitMs: 3500 });
  assert.ok(state.reads - from >= 3, `${state.reads - from} reads in ${state.now - start} ms`);
  await live.close();
});

test("a new picture after a quiet video is read at once, also in a long gap", async () => {
  const { live, state } = phone(ms => ms < 14_000 ? "a" : "b");
  // Each read makes frames for 0.4 s, and then the video is quiet until the change.
  let readAt = 0, reads = 0;
  Object.defineProperty(state, "videoAt", { get: () => { if (state.reads !== reads) { reads = state.reads; readAt = state.now; } return state.now >= 14_000 ? 14_000 : Math.min(state.now, readAt + 400); } });
  const { version } = await live.read();
  let next = await live.read({ seen: version, waitMs: 8000 });
  while ("unchanged" in next) next = await live.read({ seen: version, waitMs: 8000 });
  assert.equal(text(next), "b");
  assert.ok(state.now < 14_600, `read at ${state.now} ms`);
  await live.close();
});

test("a read that fails in a long wait is tried again at once, not after the next gap", async () => {
  const { live, state } = phone(() => "a");
  state.videoAt = Infinity;
  const { version } = await live.read();
  for (let i = 0; i < 3; i++) await live.read({ seen: version, waitMs: 8000 }); // The gap is now at its maximum.
  const read = state.session!.read, times: number[] = [];
  state.session!.read = async () => { times.push(state.now); if (times.length === 2 || times.length === 3) throw new Error("no window"); return read(); };
  await live.read({ seen: version, waitMs: 8000 });
  assert.ok(times[3] - times[1] < 300, `tried again after ${times[3] - times[1]} ms`);
  assert.equal(state.dumps, 0);
  await live.close();
});

test("a tool that holds UiAutomation for a moment does not stop the elements; one that keeps it does", async () => {
  const { live, state } = phone(() => "a");
  state.busyUntil = 600;
  assert.equal(text(await live.read()), "a");
  assert.ok(state.now < 1200, `took ${state.now} ms`);
  const before = state.now;
  assert.equal(text(await live.read()), "a");
  assert.ok(state.now - before >= 1000, "the other tool gets room to connect again");
  state.now += 15_000;
  const start = state.now;
  state.busyUntil = Infinity;
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  assert.ok(state.now - start < 1500, `took ${state.now - start} ms`);
  const reads = state.reads;
  await assert.rejects(live.read(), { status: 503, reason: "busy" });
  assert.equal(state.reads, reads, "no new try during the pause");
  state.busyUntil = 0; state.now += 15_000;
  assert.equal(text(await live.read()), "a");
  assert.equal(state.dumps, 0);
  await live.close();
});

// Chrome 133 turns its web page off 5 s after it is shown, and turns it on again when a setting changes.
const web = (page: string) => `<hierarchy rotation="0"><node text="" resource-id="com.android.chrome:id/compositor_view_holder" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="" bounds="[0,0][100,200]">`
  + `<node text="" resource-id="" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="Web View" bounds="[0,0][100,200]">${page}</node></node></hierarchy>`;
const button = '<node text="Start" resource-id="" class="android.widget.Button" package="com.android.chrome" content-desc="" clickable="true" bounds="[0,0][50,50]"></node>';
/** A phone whose web page is there as long as shown(wakes, ms) is true. */
function chrome(shown: (wakes: number, ms: number) => boolean, page?: (state: { now: number; wakes: number; wokenAt: number }) => string) {
  const state = { now: 1, wakes: 0, wokenAt: 0 };
  const live = createLiveUi({ now: () => state.now, sleep: async (ms: number) => { state.now += ms; }, videoAt: () => 1, dump: async () => { throw new Error("dump"); },
    adb: async (args: string[]) => { if (args[1]!.startsWith("settings put system touch_exploration_enabled")) { state.wakes++; state.wokenAt = state.now; } return "null\n"; },
    open: async () => ({ closed: false, close: async () => {}, read: async () => ({ width: 100, height: 200, xml: web(page?.(state) ?? (shown(state.wakes, state.now) ? button : "")) }) }) });
  return { live, state, hasButton: async (options = {}) => JSON.stringify(await live.read(options)).includes("Start") };
}

test("when Chrome turns its web page off, the reader turns it on again and never sends the empty page", async () => {
  const { live, state } = chrome((wakes, ms) => ms < 5_000 || wakes > 0);
  const { version } = await live.read();
  for (let i = 0; i < 4; i++) assert.deepEqual(await live.read({ seen: version, waitMs: 8_000 }), { version, unchanged: true });
  assert.equal(state.wakes, 1);
  await live.close();
});

test("a web page that is still opening needs no wake, and one that stays empty does not stop the reads", async () => {
  const opening = chrome((_, ms) => ms > 400);
  assert.equal(await opening.hasButton(), true);
  assert.equal(opening.state.wakes, 0);
  await opening.live.close();
  const empty = chrome(() => false);
  assert.equal(await empty.hasButton(), false);
  assert.ok(empty.state.now < 2_500, `took ${empty.state.now} ms`);
  const before = empty.state.now;
  assert.equal(await empty.hasButton(), false);
  assert.ok(empty.state.now - before < 500, "the next read does not wait again");
  assert.equal(empty.state.wakes, 1);
  await empty.live.close();
});

const webView = (inside: string) => `<node text="T" resource-id="" class="android.webkit.WebView" package="com.android.chrome" content-desc="" bounds="[0,0][100,200]">${inside}</node>`;

test("a web page that comes back empty is turned off and on again; a really empty page is not, again and again", async () => {
  // The first wake gives an empty page. The second one makes Chrome turn it off 5 s later. The third one fills it.
  const { live, state } = chrome(() => false, ({ now, wakes, wokenAt }) => [now < 3_000 ? webView(button) : "", webView(""), now - wokenAt < 5_000 ? webView("") : "", webView(button)][wakes]!);
  let tree = await live.read(), start = 0;
  for (let i = 0; i < 12; i++) {
    const next = await live.read({ seen: tree.version, waitMs: 8_000 });
    if (next.nodes) tree = next;
    if (!start && JSON.stringify(tree.nodes).includes("Start") && state.wakes === 3) start = state.now;
  }
  assert.equal(state.wakes, 3);
  assert.ok(start && start < 22_000, `back at ${start} ms`);
  await live.close();
  const blank = chrome(() => false, () => webView(""));
  let { version } = await blank.live.read();
  for (let i = 0; i < 12; i++) ({ version } = await blank.live.read({ seen: version, waitMs: 8_000 }));
  assert.equal(blank.state.wakes, 3);
  await blank.live.close();
});

test("without the reader, the slow dump gives the tree", async () => {
  const { live, state } = phone(() => "a");
  state.failOpen = true;
  assert.equal((await live.read()).slow, true);
  assert.equal(state.dumps, 1);
  state.now += 5_000;
  assert.equal((await live.read()).slow, true, "it fails again, so the next try is later");
  state.failOpen = false;
  state.now += 5_000;
  assert.equal((await live.read()).slow, true);
  state.now += 5_000;
  assert.equal(text(await live.read()), "a");
  await live.close();
});

test("adb calls that need UiAutomation close the reader first", () => {
  for (const args of [["exec-out", "uiautomator", "dump"], ["shell", "am instrument -w a/b"], ["shell", "am", "instrument"], ["shell", "settings put secure enabled_accessibility_services x"]]) assert.equal(usesUiAutomation(args), true);
  assert.equal(usesUiAutomation(["shell", "input", "tap", "1", "2"]), false);
});

test("snapshot: an agent that reads at once after a tap gets the new screen, not the old one", async () => {
  let inputAt = -Infinity;
  const { live, state } = phone(ms => ms < 600 ? "old" : ms < 900 ? `moving ${ms}` : "new", { inputAt: () => inputAt });
  inputAt = state.now;
  assert.equal(text(await live.snapshot()), "new");
  assert.ok(state.now < 1600, `took ${state.now} ms`);
  const before = state.now;
  assert.equal(text(await live.snapshot()), "new");
  assert.ok(state.now - before < 700, "with no input, it only checks that the screen is still");
  assert.deepEqual([state.opened, state.dumps], [1, 0]);
  await live.close();
});

test("snapshot: a screen that never stops still gives a tree", async () => {
  const { live, state } = phone(ms => `timer ${ms}`);
  assert.match(text(await live.snapshot())!, /^timer/);
  assert.ok(state.now < 3500, `took ${state.now} ms`);
  await live.close();
});

test("snapshot: the slow dump answers when the reader fails, or when TalkBack or another tool needs UiAutomation", async () => {
  const cases: [string, (state: ReturnType<typeof phone>["state"]) => void][] = [["reader", s => { s.failOpen = true; }], ["busy", s => { s.busyUntil = Infinity; }],
    ["TalkBack", s => { s.services = "com.google.android.marvin.talkback/.TalkBackService"; }]];
  for (const [name, set] of cases) {
    const { live, state } = phone(() => "a");
    set(state);
    assert.equal((await live.snapshot({ all: true })).count, 0, name);
    assert.deepEqual(state.dumpOptions, { all: true }, name);
    assert.equal(state.opened, state.closed, `${name}: the reader is closed first`);
    assert.ok(state.now < 2000, name);
  }
});

test("snapshot: it waits while Chrome's empty web page is turned off and on, and not for a page that is really empty", async () => {
  const filled = chrome(() => true, ({ now, wakes, wokenAt }) => wakes === 0 ? webView("") : now - wokenAt < 5000 && wakes === 1 ? webView("") : wakes === 1 ? "" : webView(button));
  assert.match(JSON.stringify(await filled.live.snapshot()), /Start/);
  assert.ok(filled.state.now < 8000, `took ${filled.state.now} ms`);
  await filled.live.close();
  const empty = chrome(() => true, () => webView(""));
  for (let i = 0; i < 3; i++) await empty.live.snapshot();
  const before = empty.state.now;
  await empty.live.snapshot();
  assert.ok(empty.state.now - before < 1000, `took ${empty.state.now - before} ms`);
  await empty.live.close();
});
