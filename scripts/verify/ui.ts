// pnpm verify:ui: the phone page in a real browser (Chromium), driven by real runner pushes.
// world.ts gives the production build, the local database, the server and the seeded session.
// The page's runner calls (/v1/phones/<id>/apps, app-installs, links, proxy) go to a fake runner
// in page.route, because no codespace runs. The pushes go to the real /api/runner/events.
// The video scenarios ("video: ...") run the real viewer and Chromium's real H.264 decoder on a
// recorded stream from a fake runner socket (fixtures/viewer-video.json), and read the canvas pixels.
// Each scenario checks what the page shows, that no page render (RSC request) ran, and that the
// console has no error. Screenshots go to .verify/ui/. Flags: --skip-build, --only <text>.
// See docs/verify-and-ci-plan.md section 3.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page, type Request, type WebSocketRoute } from "playwright";
import type { Client } from "@libsql/client";
import { adbEventMeta } from "../../lib/phone/agent-action.ts";
import { contexts, seal } from "../../lib/auth/crypto-core.ts";
import { choosePlan } from "../../lib/data/settings.ts";
import { createSim, LINK_STATES, operation, ROOT, sleep, upload, type LinkState, type LogEntry, type Sim } from "./runner-sim.ts";
import { check, RUN, startWorld, STOPPED, until, type World } from "./world.ts";

const LOG = new URL(".verify/ui.jsonl", ROOT);
const SHOTS = new URL(".verify/ui/", ROOT);
const argv = process.argv.slice(2);
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] ?? "" : "";
const write = (entry: LogEntry) => appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");

type Result = { name: string; ok: boolean; ms: number; detail: string };
const results: Result[] = [];

// ---------------------------------------------------------------- main

async function main() {
  rmSync(SHOTS, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(LOG, "");
  const started = Date.now();
  let exitCode = 1;
  let close = () => {};
  let browser: Browser | undefined;
  let kind = "";
  try {
    const world = await startWorld({ name: "ui", skipBuild: argv.includes("--skip-build"), log: write, httpsBase: true });
    close = world.close; kind = world.kind;
    // The phone page turns the pushes on for runner 42+ (installs) and 43+ (links), and shows the
    // Apps panel only when Android is ready.
    await world.database.execute({ sql: "UPDATE phones SET runner_version = 45, android_state = 'ready' WHERE id IN (?, ?)", args: [RUN.id, STOPPED.id] });
    await choosePlan(world.database, 1, "free"); // Else /app sends the user to /app/welcome.
    // A fake GitHub token that does not expire: an expired one makes the server refresh it, and a
    // failed refresh deletes the user's sessions (lib/github/github-token.ts).
    await world.database.execute({ sql: "UPDATE users SET token_cipher = ?, token_expires_at = '9999-01-01T00:00:00.000Z' WHERE id = 1",
      args: [seal("verify-fake-token", world.key, contexts.githubAccess(9000001))] });
    // No GitHub sync from the pages: the seeded token is fake, and a failed refresh ends the session.
    await world.database.execute("INSERT INTO user_syncs (user_id, next_at) VALUES (1, 9e15)");
    browser = await chromium.launch();
    const sim = createSim({ base: world.base, secret: world.key, log: write });
    for (const [name, scenario] of [...SCENARIOS, ...VIDEO_SCENARIOS]) {
      if (only && !name.includes(only)) continue;
      await world.database.executeMultiple("DELETE FROM phone_app_installs; DELETE FROM phone_links_state;");
      sim.network.down = false;
      await record(name, () => scenario({ world, sim, browser: browser! }));
    }
    exitCode = results.every(result => result.ok) ? 0 : 1;
  } catch (error) {
    console.error(`verify:ui stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await browser?.close().catch(() => {});
    close();
    printTable(kind);
    console.log(`${results.filter(r => r.ok).length}/${results.length} passed in ${((Date.now() - started) / 1000).toFixed(1)} s. Log: .verify/ui.jsonl, screenshots: .verify/ui/`);
    process.exit(exitCode);
  }
}

// ---------------------------------------------------------------- scenarios

type Ctx = { world: World; sim: Sim; browser: Browser };
type Scenario = (ctx: Ctx) => Promise<string | void>;
const phonePath = (id: string, tab?: string) => `/app/phones/${id}${tab ? `?tab=${tab}` : ""}`;
const appsPanel = (page: Page) => page.getByRole("region", { name: "Apps" });
const progress = (page: Page) => page.getByRole("article", { name: "Installation progress" });
const computer = (page: Page) => page.getByText("Your computer", { exact: true });

const SCENARIOS: [string, Scenario][] = [
  ["/app and the phone page at 1280x800 and 375x812", async ({ world, browser }) => {
    for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 375, height: 812 }]] as const) {
      const tab = await open(browser, world, "/app", { viewport });
      try {
        await tab.page.getByText("running", { exact: true }).first().waitFor({ timeout: 10_000 });
        await tab.page.screenshot({ path: shot(`app-${label}`), fullPage: true });
        await tab.page.goto(world.base + phonePath(RUN.id, "apps"));
        await appsPanel(tab.page).waitFor({ timeout: 10_000 });
        await tab.page.screenshot({ path: shot(`phone-${label}`), fullPage: true });
        tab.done();
      } finally { await tab.close(); }
    }
  }],
  ["install: upload to App installed, then failed, then cancelled, with no page render", async ({ world, sim, browser }) => {
    const tab = await open(browser, world, phonePath(RUN.id, "apps"));
    try {
      await appsPanel(tab.page).waitFor({ timeout: 10_000 });
      await tab.stream();
      const renders = tab.renders(), navigations = tab.navigations();
      // The real runner (apps.mjs → install-notifier.mjs → events.mjs), with a fake adb.
      const { apps, notifier } = await sim.installRunner(RUN.cs, { install: async () => { await sleep(1500); } });
      const o = await upload(apps, { bytes: 8 * 1024, chunk: 1024, gapMs: 150, filename: "ui-demo.apk" });
      await progress(tab.page).getByText("ui-demo.apk").waitFor({ timeout: 8000 });
      await tab.page.screenshot({ path: shot("install-uploading") });
      await apps.complete(o.id);
      await progress(tab.page).getByText("App installed").first().waitFor({ timeout: 15_000 });
      await notifier.idle();
      await tab.page.screenshot({ path: shot("install-succeeded") });
      let seq = 100;
      for (const [stage, text] of [["failed", "Installation failed"], ["cancelled", "Installation cancelled"]] as const) {
        const op = operation({ stage: "downloading", filename: `ui-${stage}.example.com` });
        await pushInstall(sim, ++seq, op);
        await progress(tab.page).getByText(`ui-${stage}.example.com`).waitFor({ timeout: 8000 });
        await pushInstall(sim, ++seq, { ...op, stage, canCancel: false, ...(stage === "failed" ? { error: "INSTALL_FAILED_INVALID_APK" } : {}) });
        await progress(tab.page).getByText(text).first().waitFor({ timeout: 8000 });
        await tab.page.screenshot({ path: shot(`install-${stage}`) });
      }
      check(tab.renders() === renders, `${tab.renders() - renders} RSC requests`);
      check(tab.navigations() === navigations, `${tab.navigations() - navigations} navigations after load: ${tab.navigated()}`);
      tab.done();
    } finally { await tab.close(); }
  }],
  ["links: wait, open, relay, laptop proxy, direct, with no page render", async ({ world, sim, browser }) => {
    const tab = await open(browser, world, phonePath(RUN.id));
    let state: LinkState = "empty";
    const notifier = sim.linksRunner(RUN.cs, async () => LINK_STATES[state]);
    try {
      await tab.stream();
      const renders = tab.renders();
      const show = async (name: LinkState, test: () => Promise<unknown>) => {
        state = name; await notifier.check(); await notifier.idle();
        await until(test, 8000);
        await tab.page.screenshot({ path: shot(`links-${name}`) });
      };
      const row = (port: number, text: string) => async () => check(await tab.page.getByText(`Port ${port}`).locator("..").getByText(text).count() > 0, `Port ${port} ${text}`);
      await show("sshWait", row(8081, "Waiting"));
      await show("sshOpen", row(8081, "Open"));
      await show("relayOpen", async () => { await row(8081, "Open")(); await row(3000, "Open")(); });
      await show("proxyOn", async () => check(await tab.page.getByText("Through your computer").count() === 1, "Internet: through your computer"));
      await show("direct", async () => check(await computer(tab.page).count() === 0, "the panel is gone"));
      check(tab.renders() === renders, `${tab.renders() - renders} RSC requests`);
      tab.done();
    } finally { notifier.stop(); await tab.close(); }
  }],
  ["links: the stored summary shows at load, with no runner read", async ({ world, sim, browser }) => {
    await world.database.execute({ sql: "UPDATE phones SET last_started_at = ? WHERE id = ?", args: [new Date(Date.now() - 600_000).toISOString(), RUN.id] });
    const notifier = sim.linksRunner(RUN.cs, async () => LINK_STATES.sshOpen);
    try {
      await notifier.check(); await notifier.idle();
      const at = Date.now();
      const tab = await open(browser, world, phonePath(RUN.id));
      try {
        // In the first HTML: no wait for the stream or a runner read.
        await tab.page.getByText("Port 8081").waitFor({ timeout: 5000 });
        const shownMs = Date.now() - at;
        check(await tab.page.getByText("Port 8081").locator("..").getByText("Open").count() > 0, "Port 8081 Open");
        await tab.stream();
        await sleep(2000);
        check(tab.runner.linkReads === 0 && tab.runner.proxyReads === 0, `runner reads: links ${tab.runner.linkReads}, proxy ${tab.runner.proxyReads}`);
        await tab.page.screenshot({ path: shot("links-stored") });
        tab.done();
        return `shown ${shownMs} ms after the page opened, 0 runner reads`;
      } finally { await tab.close(); }
    } finally { notifier.stop(); }
  }],
  ["links: a row from before the last start is not shown; one links and proxy read, at the same time", async ({ world, browser }) => {
    const started = new Date(Date.now() - 60_000).toISOString();
    await world.database.execute({ sql: "UPDATE phones SET last_started_at = ? WHERE id = ?", args: [started, RUN.id] });
    const old = { links: [{ port: 3000, route: "ssh", open: true }], egress: { mode: "direct", port: null, lock: false, laptop_connected: null, udp: "open" } };
    await world.database.execute({ sql: "INSERT INTO phone_links_state (phone_id, seq, body, updated_at) VALUES (?, 1, ?, ?)",
      args: [RUN.id, JSON.stringify(old), new Date(Date.parse(started) - 3_600_000).toISOString()] });
    const tab = await open(browser, world, phonePath(RUN.id));
    tab.runner.delayMs = 1000;
    tab.runner.links = [{ port: 5173, route: "ssh", listening: true }];
    try {
      await tab.page.getByText("Port 5173").waitFor({ timeout: 8000 });
      check(await tab.page.getByText("Port 3000").count() === 0, "the old run's Port 3000 shows");
      await tab.stream();
      await sleep(2000);
      check(await tab.page.getByText("Port 3000").count() === 0, "the stream brought back the old Port 3000");
      check(tab.runner.linkReads === 1 && tab.runner.proxyReads === 1, `runner reads: links ${tab.runner.linkReads}, proxy ${tab.runner.proxyReads}`);
      check(tab.runner.peak === 2, `links and proxy ran one after the other (peak ${tab.runner.peak})`);
      tab.done();
      return "old row hidden; links and proxy read once each, both at once";
    } finally { await tab.close(); }
  }],
  ["links: an old runner (42) polls links and proxy together every 30 s (fake clock)", async ({ world, browser }) => {
    await world.database.execute({ sql: "UPDATE phones SET runner_version = 42 WHERE id = ?", args: [RUN.id] });
    try {
      const tab = await open(browser, world, phonePath(RUN.id), { clock: true });
      tab.runner.delayMs = 500;
      try {
        const settled = () => tab.runner.inFlight === 0;
        await until(async () => check(tab.runner.linkReads === 1 && tab.runner.proxyReads === 1 && settled(), `first reads ${tab.runner.linkReads}/${tab.runner.proxyReads}`), 8000);
        check(tab.runner.peak === 2, `first poll peak ${tab.runner.peak}`);
        tab.runner.peak = 0;
        await tab.page.clock.runFor(31_000);
        await until(async () => check(tab.runner.linkReads === 2 && tab.runner.proxyReads === 2 && settled(), `after 31 s ${tab.runner.linkReads}/${tab.runner.proxyReads}`), 5000);
        check(tab.runner.peak === 2, `second poll peak ${tab.runner.peak}`);
        tab.done({ ignore: /EventSource|events/ });
        return "2 polls, each with links and proxy at once";
      } finally { await tab.close(); }
    } finally { await world.database.execute({ sql: "UPDATE phones SET runner_version = 45 WHERE id = ?", args: [RUN.id] }); }
  }],
  ["an agent adb row: the Log tab shows it once, the screen gets one action", async ({ world, browser }) => {
    const tab = await open(browser, world, phonePath(RUN.id));
    try {
      await tab.stream();
      const renders = tab.renders();
      const id = await insertAction(world.database);
      const log = tab.page.getByRole("tabpanel");
      // The Log shows the adb row in words (lib/phone/agent-action.ts): keyevent 4 is "Press Back".
      await log.getByText("Press Back", { exact: true }).first().waitFor({ timeout: 8000 });
      await sleep(3000); // Later reads must not add it again.
      const rows = await log.getByText("Press Back", { exact: true }).count();
      const actions = await tab.page.evaluate(id => (window as unknown as { verifyActions: number[] }).verifyActions.filter(a => a === id).length, id);
      check(rows === 1 && actions === 1, `${rows} Log rows, ${actions} actions`);
      check(tab.renders() === renders, `${tab.renders() - renders} RSC requests`);
      await tab.page.screenshot({ path: shot("agent-action") });
      tab.done();
      return "the action reaches the screen overlay (emuly:actions); drawing the mark needs the video (Part C)";
    } finally { await tab.close(); }
  }],
  ["idle stream: the first check sees an install and replays the agent tap", async ({ world, sim, browser }) => {
    await world.database.execute({ sql: "UPDATE phones SET display_size = '1080x2400' WHERE id = ?", args: [RUN.id] });
    const tab = await open(browser, world, phonePath(RUN.id, "apps"), { clock: true, setup: async context => {
      await context.addInitScript(() => { document.hasFocus = () => false; });
    } });
    try {
      await appsPanel(tab.page).waitFor({ timeout: 10_000 });
      await tab.stream();
      // The request starts only after the stream closes. Deliver the push before the first check reaches the server.
      let tapId = 0;
      await tab.page.route(/\/app\/events\?check=1(?:&|$)/, async route => {
        tapId = await insertAction(world.database, ["shell", "input", "tap", "20", "30"]);
        await pushInstall(sim, 1, operation({ stage: "installing", filename: "ui-after-idle.apk" }));
        await route.continue();
      }, { times: 1 });
      await tab.page.clock.fastForward(631_000);
      await progress(tab.page).getByText("ui-after-idle.apk").waitFor({ timeout: 8000 });
      await until(async () => {
        const delivered = await tab.page.evaluate(id => (window as unknown as { verifyActions: number[] }).verifyActions.filter(action => action === id).length, tapId);
        check(delivered === 1, `the tap that woke the stream was delivered ${delivered} times`);
      }, 3000);
      tab.done({ ignore: /EventSource|events/ });
    } finally { await tab.close(); }
  }],
  ["install backstop: no push for 60 s asks once, 120 s asks again (fake clock)", async ({ world, sim, browser }) => {
    const tab = await open(browser, world, phonePath(RUN.id, "apps"), { clock: true });
    try {
      await appsPanel(tab.page).waitFor({ timeout: 10_000 });
      await tab.stream();
      const op = operation({ stage: "installing", canCancel: false, filename: "ui-silent.example.com" });
      tab.runner.operations = [op];
      await pushInstall(sim, 1, op);
      await progress(tab.page).getByText("ui-silent.example.com").waitFor({ timeout: 8000 });
      const asks = () => tab.runner.installReads;
      const before = asks();
      await tab.page.clock.runFor(45_000);
      await sleep(500);
      check(asks() === before, `asked after 45 s (${asks() - before})`);
      await tab.page.clock.runFor(30_000); // 75 s: one 15 s tick after the 60 s mark.
      await until(async () => check(asks() === before + 1, `asks after 75 s: ${asks() - before}`), 3000);
      await tab.page.clock.runFor(60_000); // 135 s.
      await until(async () => check(asks() === before + 2, `asks after 135 s: ${asks() - before}`), 3000);
      tab.done({ ignore: /EventSource|events/ });
      return "asked at 60-75 s and 120-135 s";
    } finally { await tab.close(); }
  }],
  ["a stopped phone: the install panel is empty, a push for it changes nothing", async ({ world, sim, browser }) => {
    await world.database.execute({ sql: "UPDATE phones SET state = 'stopped' WHERE id = ?", args: [STOPPED.id] });
    const tab = await open(browser, world, phonePath(STOPPED.id, "apps"));
    try {
      await tab.stream();
      const reply = await pushInstall(sim, 1, operation({ filename: "ui-stopped.example.com" }), STOPPED.cs);
      check(reply.result === "stale", `push answer ${reply.result}`);
      await sleep(3000);
      check(await progress(tab.page).count() === 0, "an install shows");
      await tab.page.screenshot({ path: shot("stopped-phone") });
      tab.done();
    } finally { await tab.close(); }
  }],
];

// ---------------------------------------------------------------- live video

type Rgb = [number, number, number];
type VideoFixture = { width: number; height: number; config: string; colors: Record<string, { rgb: Rgb; frames: { key: boolean; data: string }[] }> };
/** Three solid colours, each an IDR frame and two P frames, 180x320 H.264 baseline from ffmpeg/libx264. */
const VIDEO_FIXTURE = JSON.parse(readFileSync(new URL("fixtures/viewer-video.json", import.meta.url), "utf8")) as VideoFixture;
type Color = "red" | "green" | "blue";
// OpusHead (2 channels, pre-skip 312, 48 kHz) and a 20 ms Opus silence frame.
const OPUS_HEAD = Buffer.from([...Buffer.from("OpusHead"), 1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
const OPUS_SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);

/**
 * A fake runner behind the page's video socket (/app/phones/<id>/stream). It answers the ticket route,
 * pongs, and a keyframe request with the current colour, and counts sockets and keyframe requests.
 * Packets use the browser header from the runner: flags (KEY 1, CONFIG 2, AUDIO 4), PTS u64, send time f64.
 */
function fakeVideo() {
  const sockets: WebSocketRoute[] = [];
  const inputs: { type?: string; action?: string; x?: number; y?: number; width?: number; height?: number }[] = [];
  const state = { color: "red" as Color, pts: 0, keyframeRequests: 0, tickets: 0, stills: 0, audioHead: true };
  const packet = (flags: number, data: Buffer) => {
    const head = Buffer.alloc(17);
    head.writeUInt8(flags, 0); head.writeBigUInt64BE(BigInt(state.pts += 100_000), 1); head.writeDoubleBE(Date.now(), 9);
    return Buffer.concat([head, data]);
  };
  const last = () => sockets.at(-1);
  const frames = (color: Color) => VIDEO_FIXTURE.colors[color]!.frames.map(frame => ({ key: frame.key, data: Buffer.from(frame.data, "base64") }));
  const sendColor = (color: Color, ws: WebSocketRoute | undefined) => {
    state.color = color;
    for (const frame of frames(color)) ws?.send(packet(frame.key ? 1 : 0, frame.data));
  };
  const sendConfig = (ws: WebSocketRoute | undefined) => { ws?.send(packet(2, Buffer.from(VIDEO_FIXTURE.config, "base64"))); };
  const video = {
    state, sockets, inputs,
    get socket() { return last(); },
    /** The phone screen changes to `color`: one keyframe, then its P frames. */
    show(color: Color) { sendColor(color, last()); },
    audio(count: number, ws: WebSocketRoute | undefined = last()) { for (let i = 0; i < count; i++) ws?.send(packet(4, OPUS_SILENCE)); },
    async setup(context: BrowserContext) {
      await context.route(/\/app\/phones\/[^/]+\/stream-ticket/, route => {
        state.tickets++;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ticket: `verify-video-${state.tickets}` }) });
      });
      // The still-image socket (png-connection.ts) fills the gap while the video starts or reconnects.
      // It shares the ticket route. Accept it and send nothing: these checks read only the video canvas.
      await context.routeWebSocket(/\/app\/phones\/[^/]+\/frames(\?|$)/, () => { state.stills++; });
      await context.routeWebSocket(/\/app\/phones\/[^/]+\/stream(\?|$)/, ws => {
        sockets.push(ws);
        ws.onMessage(message => {
          if (typeof message !== "string") return;
          const body = JSON.parse(message) as { type?: string; time?: number };
          if (["touch", "key", "text", "paste"].includes(body.type ?? "")) inputs.push(body);
          if (body.type === "ping") ws.send(JSON.stringify({ type: "pong", time: body.time, server: Date.now() }));
          if (body.type === "keyframe") { state.keyframeRequests++; sendConfig(ws); sendColor(state.color, ws); }
        });
        // Like the runner: the stream starts with the audio config (sent once per stream), then video.
        if (state.audioHead) ws.send(packet(6, OPUS_HEAD));
        sendConfig(ws); sendColor(state.color, ws);
      });
    },
  };
  return video;
}

/** The colour at the middle of the live canvas, or null when nothing was drawn. */
const canvasColor = (page: Page) => page.evaluate(() => {
  const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="Live Android screen"]');
  if (!canvas || !canvas.width) return null;
  const [r, g, b] = canvas.getContext("2d")!.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
  return [r, g, b] as [number, number, number];
});
const near = (color: Rgb | null, want: Rgb) => !!color && color.every((value, i) => Math.abs(value - want[i]!) < 40);
async function waitColor(page: Page, color: Color, ms = 5000, why = "") {
  const want = VIDEO_FIXTURE.colors[color]!.rgb;
  let last: Rgb | null = null;
  await until(async () => { last = await canvasColor(page); check(near(last, want), `canvas is ${JSON.stringify(last)}, not ${color}${why ? ` (${why})` : ""}`); }, ms);
}
/**
 * Hide or show the tab. Headless Chromium has no real tab switch, so this sets what the page reads
 * (document.hidden, visibilityState) and fires the same events. The viewer only reads those.
 */
const installVisibility = (context: BrowserContext) => context.addInitScript(() => {
  const w = window as unknown as { verifyHidden: boolean };
  w.verifyHidden = false;
  Object.defineProperty(Document.prototype, "hidden", { configurable: true, get: () => w.verifyHidden });
  Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get: () => w.verifyHidden ? "hidden" : "visible" });
});
const setHidden = (page: Page, hidden: boolean) => page.evaluate(value => {
  (window as unknown as { verifyHidden: boolean }).verifyHidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
  if (!value) window.dispatchEvent(new Event("focus"));
}, hidden);

async function openVideo(browser: Browser, world: World, video: ReturnType<typeof fakeVideo>, setup?: (context: BrowserContext) => Promise<void>) {
  const tab = await open(browser, world, phonePath(RUN.id), { setup: async context => { await installVisibility(context); await video.setup(context); await setup?.(context); } });
  const supported = await tab.page.evaluate(async () => "VideoDecoder" in window
    && (await VideoDecoder.isConfigSupported({ codec: "avc1.42c01f" })).supported === true).catch(() => false);
  check(supported, "this Chromium cannot decode H.264 with WebCodecs, so the video checks cannot run");
  await until(async () => check(video.sockets.length > 0, "the page opened no video socket"), 15_000);
  await waitColor(tab.page, "red", 10_000, "first frame");
  return tab;
}

const VIDEO_SCENARIOS: [string, Scenario][] = [
  ["video: screen elements: an agent taps by label; a person gets no buttons", async ({ world, browser }) => {
    const key = `emuly_key_${randomBytes(32).toString("base64url")}`;
    await world.database.execute({ sql: "INSERT INTO agent_keys (user_id, name, key_hash, created_at, expires_at) VALUES (1, 'verify-browser', ?, ?, ?)",
      args: [createHash("sha256").update(key).digest("base64url"), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString()] });
    const screens = [
      [{ label: "Gmail", left: 10, top: 10, width: 20, height: 10 }, { label: "Card", left: 0, top: 50, width: 100, height: 30 }, { label: "Buy", left: 80, top: 60, width: 15, height: 10 }],
      [{ label: "Compose", left: 60, top: 80, width: 30, height: 10 }]];
    let reads = 0, screen = 0, broken = false;
    const elements = async (context: BrowserContext) => {
      await context.route(/\/app\/phones\/[^/]+\/ui(\?|$)/, route => { reads++;
        return broken ? route.fulfill({ status: 503, contentType: "application/json", body: "{}" })
          : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ width: 1080, height: 1920, elements: screens[screen] }) }); });
    };
    const person = fakeVideo(), human = await openVideo(browser, world, person, elements);
    try {
      await sleep(1000);
      check(await human.page.getByRole("group", { name: "Phone screen elements" }).count() === 0 && reads === 0, `a person gets the elements (${reads} reads)`);
      human.done();
    } finally { await human.close(); }

    const video = fakeVideo();
    const tab = await openVideo(browser, world, video, async context => {
      await elements(context);
      await context.clearCookies();
      await context.addCookies([{ name: "emuly_agent", value: key, domain: new URL(world.base).hostname, path: "/", httpOnly: true, sameSite: "Lax" }]);
    });
    try {
      const button = (name: string) => tab.page.getByRole("button", { name, exact: true });
      const taps = () => video.inputs.filter(input => input.type === "touch" && input.action === "down");
      const at = (tap: (typeof video.inputs)[number] | undefined, x: number, y: number) => check(tap && Math.abs(tap.x! / tap.width! * 100 - x) < 2 && Math.abs(tap.y! / tap.height! * 100 - y) < 2, `tap ${JSON.stringify(tap)}, not ${x}% ${y}%`);
      await button("Buy").click(); // The small button inside the card is on top.
      at(taps()[0], 87.5, 65);
      check(await button("Gmail").getAttribute("aria-disabled") === "true", "the old buttons still work after a tap");
      const old = (await button("Gmail").boundingBox())!;
      await tab.page.mouse.click(old.x + old.width / 2, old.y + old.height / 2);
      check(taps().length === 1, "a click on an old button reached the phone");
      await button("Gmail").click(); // Playwright waits until the button is enabled again.
      at(taps()[1], 20, 15);
      await until(async () => check(await button("Gmail").getAttribute("aria-disabled") === null, "the buttons stay disabled"), 5000);
      screen = 1;
      await button("Gmail").evaluate(node => (node as HTMLElement).click()); // A click with no pointer.
      await button("Compose").waitFor({ timeout: 5000 });
      check(taps().length === 3, `${taps().length} taps after element.click()`);
      at(taps()[2], 20, 15);
      await until(async () => check(await button("Compose").getAttribute("aria-disabled") === null, "Compose stays disabled"), 5000);
      await button("Compose").press("Enter");
      check(taps().length === 4 && !video.inputs.some(input => input.type === "key"), "Enter did not tap once, or also went to the phone as a key");
      await until(async () => check(await button("Compose").getAttribute("aria-disabled") === null, "Compose stays disabled"), 5000);
      const box = (await button("Compose").boundingBox())!;
      await tab.page.mouse.move(box.x + 5, box.y + 5); await tab.page.mouse.down(); await tab.page.mouse.move(box.x + 5, box.y - 100, { steps: 5 }); await tab.page.mouse.up();
      check(video.inputs.filter(input => input.action === "move").length >= 5, "a swipe from a button did not reach the phone");
      await tab.page.addStyleTag({ content: '[aria-label="Phone screen elements"] button { box-shadow: inset 0 0 0 1px #fff; color: #fff !important }' });
      await tab.page.screenshot({ path: shot("screen-elements") });
await until(async () => check(await button("Compose").getAttribute("aria-disabled") === null, "Compose stays disabled"), 5000);
      broken = true; // The screen never holds still: the old buttons go, and the picture takes clicks again.
      const before = taps().length;
      await button("Compose").click();
      await button("Compose").waitFor({ state: "detached", timeout: 12_000 });
      await tab.page.mouse.click(box.x + 5, box.y + 5);
      check(taps().length === before + 2, "the picture does not take clicks without a tree");
      tab.done({ ignore: /503/ });
      return `${reads} reads`;
    } finally { await tab.close(); }
  }],
  ["video: the real decoder draws each new phone screen", async ({ world, browser }) => {
    const video = fakeVideo();
    const tab = await openVideo(browser, world, video);
    try {
      for (const color of ["green", "blue", "red"] as const) { video.show(color); await waitColor(tab.page, color); }
      check(video.sockets.length === 1, `${video.sockets.length} sockets for one view`);
      await tab.page.screenshot({ path: shot("video-live") });
      tab.done();
    } finally { await tab.close(); }
  }],
  ["video: a tab that comes back shows the newest screen at once, with no keyframe trip and no reconnect", async ({ world, browser }) => {
    // The bug this guards (1 Dec 2026): the phone changed while the tab was hidden, then stood still.
    // The tab came back "streaming" with the old picture for 25 s, because a still phone sends nothing.
    const video = fakeVideo();
    const tab = await openVideo(browser, world, video);
    try {
      const asked = video.state.keyframeRequests;
      await setHidden(tab.page, true);
      video.show("green"); video.show("blue");
      await sleep(500); // the hidden tab decodes, but must not draw
      check(near(await canvasColor(tab.page), VIDEO_FIXTURE.colors.red!.rgb), "a hidden tab drew a frame");
      await setHidden(tab.page, false);
      await waitColor(tab.page, "blue", 1000, "the newest hidden frame, drawn on return");
      check(video.state.keyframeRequests === asked, "the return asked for a keyframe although it held a frame");
      check(video.sockets.length === 1, "the return reconnected");
      tab.done();
    } finally { await tab.close(); }
  }],
  ["video: a frame still decoding when the tab comes back is drawn, 20 times in a row", async ({ world, browser }) => {
    // The race the unit tests missed: the real decoder is asynchronous. A frame sent just before the
    // return finishes decoding after it, and must still reach the screen.
    const video = fakeVideo();
    const tab = await openVideo(browser, world, video);
    try {
      const order: Color[] = ["green", "blue", "red"];
      for (let i = 0; i < 20; i++) {
        const color = order[i % 3]!;
        await setHidden(tab.page, true);
        video.show(order[(i + 2) % 3]!);
        await sleep(150);
        video.show(color);
        await setHidden(tab.page, false); // no wait: the last frames are still in flight or decoding
        await waitColor(tab.page, color, 2000, `cycle ${i}`);
        await sleep(400); // let the 250 ms resume guard pass
      }
      check(video.sockets.length === 1, `${video.sockets.length} sockets in 20 cycles`);
      tab.done();
    } finally { await tab.close(); }
  }],
  ["video: a dropped socket reconnects and draws the new stream", async ({ world, browser }) => {
    const video = fakeVideo();
    const tab = await openVideo(browser, world, video);
    try {
      video.state.color = "green";
      await video.socket!.close({ code: 1006 });
      await until(async () => check(video.sockets.length === 2, "no reconnect after the socket dropped"), 10_000);
      await waitColor(tab.page, "green", 5000, "after the reconnect");
      const ticket = (ws: WebSocketRoute) => new URL(ws.url()).searchParams.get("ticket");
      check(ticket(video.sockets[1]!) !== ticket(video.sockets[0]!), "the reconnect reused the old ticket");
      tab.done({ ignore: /WebSocket/ });
    } finally { await tab.close(); }
  }],
  ["video: a recording started mid-stream has the phone's audio track and plays its frames", async ({ world, browser }) => {
    // The OpusHead comes once, when the stream starts. Record is clicked later, so the recording must
    // carry the head it saw before. Checked in the saved MP4: an Opus track with the real values.
    const video = fakeVideo();
    const tab = await openVideo(browser, world, video);
    try {
      video.audio(25); await sleep(300);
      await tab.page.getByRole("button", { name: "Record", exact: true }).click();
      for (const color of ["green", "blue"] as const) { video.show(color); video.audio(10); await sleep(200); }
      const download = tab.page.waitForEvent("download", { timeout: 10_000 });
      await tab.page.getByRole("button", { name: "Stop recording and save" }).click();
      const file = readFileSync(await (await download).path());
      const text = file.toString("latin1");
      check(text.includes("avc1") && text.includes("soun"), "the MP4 lacks its video or audio track");
      const at = file.indexOf("dOps") + 4;
      check(at > 4, "the audio track has no Opus config (OpusHead was lost)");
      const ops = { channels: file[at + 1], preSkip: file.readUInt16BE(at + 2), rate: file.readUInt32BE(at + 4) };
      check(ops.channels === 2 && ops.preSkip === 312 && ops.rate === 48_000, `wrong Opus config ${JSON.stringify(ops)}`);
      // Chromium plays it: the file is a real MP4, not only the right boxes.
      const played = await tab.page.evaluate(async bytes => {
        const element = document.createElement("video");
        element.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/mp4" }));
        element.muted = true;
        await new Promise((resolve, reject) => { element.onloadedmetadata = resolve; element.onerror = () => reject(new Error(String(element.error?.code))); });
        return { width: element.videoWidth, height: element.videoHeight, duration: element.duration };
      }, [...file]);
      check(played.width === VIDEO_FIXTURE.width && played.height === VIDEO_FIXTURE.height, `the MP4 plays at ${played.width}x${played.height}`);
      tab.done();
      return `${file.length} bytes, ${played.duration.toFixed(2)} s`;
    } finally { await tab.close(); }
  }],
];

const pushInstall = (sim: Sim, seq: number, op: Record<string, unknown>, codespace = RUN.cs) =>
  sim.raw({ type: "install.state", seq, operation: op }, { codespace });

/** An agent key row, as recordPhoneAdb in lib/phone/phone-activity.ts writes it. */
async function insertAction(database: Client, args = ["shell", "input", "keyevent", "4"]) {
  const next = Number((await database.execute("SELECT coalesce(max(id), 0) + 1 AS n FROM events")).rows[0]?.n);
  await database.execute({ sql: "INSERT INTO events (id, user_id, phone_id, ts, kind, message, meta) VALUES (?, 1, ?, ?, 'adb', ?, ?)",
    args: [next, RUN.id, new Date().toISOString(), `adb ${args.join(" ")} [agent key ${next}]`, adbEventMeta(args, 0, 1)] });
  return next;
}

// ---------------------------------------------------------------- the browser

/** The fake runner of one tab. links and proxy reads are counted; `delayMs` holds their replies, `peak` is the most at once. */
type FakeRunner = { operations: unknown[]; installReads: number; linkReads: number; proxyReads: number; links: unknown[];
  delayMs: number; inFlight: number; peak: number };
type Tab = { page: Page; context: BrowserContext; runner: FakeRunner;
  renders(): number; navigations(): number; navigated(): string; stream(): Promise<void>;
  /** Fails on a console error or a failed request since the open. */
  done(opts?: { ignore?: RegExp }): void; close(): Promise<void> };

/**
 * A new context with the seeded session cookie, at `path`. The runner calls of the page go to a
 * fake runner. `clock`: Playwright's fake clock, installed before the page loads.
 */
async function open(browser: Browser, world: World, path: string,
  { viewport = { width: 1280, height: 800 }, clock = false, setup }: { viewport?: { width: number; height: number }; clock?: boolean; setup?: (context: BrowserContext) => Promise<void> } = {}): Promise<Tab> {
  const context = await browser.newContext({ viewport });
  const host = new URL(world.base).hostname;
  await context.addCookies([{ name: "emuly_session", value: world.session, domain: host, path: "/", httpOnly: true, sameSite: "Lax" }]);
  const runner: FakeRunner = { operations: [], installReads: 0, linkReads: 0, proxyReads: 0, links: [], delayMs: 0, inFlight: 0, peak: 0 };
  await context.route(/\/v1\/phones\/[^/]+\/(apps|app-installs|links|proxy)(\?|$)/, async route => {
    const name = /\/(apps|app-installs|links|proxy)(\?|$)/.exec(route.request().url())![1];
    if (name === "app-installs") runner.installReads++;
    const linkCall = name === "links" || name === "proxy";
    if (name === "links") runner.linkReads++;
    if (name === "proxy") runner.proxyReads++;
    if (linkCall) {
      runner.peak = Math.max(runner.peak, ++runner.inFlight);
      await sleep(runner.delayMs);
      runner.inFlight--;
    }
    const body = { apps: { apps: [] }, "app-installs": { operations: runner.operations }, links: { links: runner.links },
      proxy: { mode: "direct", port: null, lock: false, laptop_connected: null, udp: "open" } }[name!];
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  // The phone card still: the server takes it from the runner through GitHub, and no codespace runs.
  await context.route(/\/app\/phones\/[^/]+\/screen\.png/, route => route.fulfill({ status: 200, contentType: "image/png", body: PIXEL }));
  // VERCEL=1 renders the Vercel Analytics tags; only Vercel serves their scripts.
  await context.route(/\/_vercel\//, route => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  // The overlay's input: each agent action the stream hands to the screen.
  await context.addInitScript(() => {
    const seen: number[] = [];
    (window as unknown as { verifyActions: number[] }).verifyActions = seen;
    window.addEventListener("emuly:actions", event => {
      for (const item of (event as CustomEvent<{ actions?: { id: number }[] }>).detail?.actions ?? []) seen.push(item.id);
    });
  });
  await setup?.(context);
  const page = await context.newPage();
  if (clock) await page.clock.install();
  const errors: string[] = [];
  let renders = 0, streams = 0;
  const navigations: string[] = [];
  page.on("console", message => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
  page.on("pageerror", error => errors.push(`page: ${error.message}`));
  page.on("requestfailed", (request: Request) => {
    // A navigation aborts the open stream and the link prefetches.
    if (request.failure()?.errorText !== "net::ERR_ABORTED") errors.push(`failed: ${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText}`);
  });
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()}: ${new URL(response.url()).pathname}`); });
  page.on("request", request => {
    if (request.headers()["rsc"] === "1" || request.url().includes("_rsc=")) renders++;
    if (request.url().includes("/app/events")) streams++;
  });
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
  await page.goto(world.base + path);
  return {
    page, context, runner,
    renders: () => renders, navigations: () => navigations.length, navigated: () => navigations.join(" "),
    stream: () => until(async () => check(streams > 0, "no /app/events stream"), 10_000).then(() => sleep(1500)).then(() => {}),
    done({ ignore } = {}) {
      const left = errors.filter(error => !ignore?.test(error) && !VIDEO.test(error));
      check(left.length === 0, left.slice(0, 5).join("\n"));
    },
    // The last view of each tab, for a failed scenario.
    async close() {
      const name = `last-${++tabs}`;
      await page.screenshot({ path: shot(name) }).catch(() => {});
      write({ tab: name, url: page.url(), errors });
      await context.close();
    },
  };
}

let tabs = 0;
/**
 * The live video asks the runner for a ticket, and no codespace runs, so the server refuses it and
 * the console logs that. Part C checks the video on a real phone. A navigation also aborts the still.
 */
const VIDEO = /stream-ticket|Failed to load resource: the server responded with a status of 403|screen\.png net::ERR_ABORTED/;
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const shot = (name: string) => new URL(`${name}.png`, SHOTS).pathname.replace(/^\/([A-Za-z]:)/, "$1");

// ---------------------------------------------------------------- output

async function record(name: string, scenario: () => Promise<string | void>) {
  const at = Date.now();
  let result: Result;
  try { result = { name, ok: true, ms: 0, detail: (await scenario()) ?? "" }; }
  catch (error) { result = { name, ok: false, ms: 0, detail: error instanceof Error ? error.message : String(error) }; }
  result.ms = Date.now() - at;
  results.push(result);
  write({ result });
  console.log(`${result.ok ? "PASS" : "FAIL"} ${name} (${result.ms} ms)${result.ok ? "" : ` - ${result.detail}`}`);
}

function printTable(kind: string) {
  if (!results.length) return;
  const rows = results.map(r => [r.ok ? "PASS" : "FAIL", r.name, `${(r.ms / 1000).toFixed(1)} s`]);
  const widths = [0, 1, 2].map(i => Math.max(...rows.map(row => row[i]!.length)));
  console.log(`\nDatabase: ${kind}. Browser: Chromium (Playwright).`);
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join("  "));
}

await main();
