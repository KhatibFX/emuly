import { test } from "node:test";
import assert from "node:assert/strict";
import { createUiReader, keyboardArea, parseUi } from "../../phone/runner/ui-tree.mjs";

const XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
<node index="0" text="Tom &amp; Jerry &#10;2" resource-id="com.example:id/title" class="android.widget.TextView" package="com.example" content-desc="" clickable="false" enabled="true" bounds="[40,100][1040,200]" />
<node index="1" text="" resource-id="" class="android.widget.ImageButton" package="com.example" content-desc="Back" clickable="true" enabled="true" bounds="[0,0][100,100]" />
<node index="2" text="Submit" resource-id="" class="android.widget.Button" package="com.example" content-desc="" clickable="true" enabled="false" bounds="[100,300][300,401]" />
<node index="3" text="Hidden" resource-id="" class="android.view.View" package="com.example" content-desc="" clickable="false" enabled="true" bounds="[0,0][0,0]" />
</node></hierarchy>UI hierchary dumped to: /dev/tty`;

test("parseUi keeps useful visible nodes with a tap point, and all=1 keeps every node", () => {
  const tree = parseUi(XML)!;
  assert.equal(tree.package, "com.example");
  assert.equal(tree.rotation, 0);
  assert.deepEqual(tree.nodes, [
    { text: "Tom & Jerry \n2", id: "com.example:id/title", class: "TextView", bounds: [40, 100, 1040, 200], tap: [540, 150] },
    { desc: "Back", class: "ImageButton", bounds: [0, 0, 100, 100], tap: [50, 50], flags: ["clickable"] },
    { text: "Submit", class: "Button", bounds: [100, 300, 300, 401], tap: [200, 351], flags: ["clickable", "disabled"] },
  ]);
  assert.equal(parseUi(XML, { all: true })!.count, 5);
  assert.equal(parseUi("ERROR: null root node returned by UiTestAutomationBridge."), null);
});

test("the reader retries null root node, then fails with a hint", async () => {
  const replies = ["ERROR: null root node returned by UiTestAutomationBridge.", XML];
  const waits: number[] = [];
  const reader = createUiReader({ adb: async (args: string[]) => args[1] === "wm" ? "" : replies.shift()!, sleep: async (ms: number) => { waits.push(ms); } });
  const tree = await reader.read();
  assert.equal(tree.tries, 2);
  assert.equal(tree.count, 3);
  assert.deepEqual(waits, [300]);

  const failing = createUiReader({ adb: async () => { throw Object.assign(new Error("exit 1"), { stdout: "ERROR: null root node returned", stderr: "" }); },
    sleep: async () => {} });
  await assert.rejects(failing.read(), (error: Error & { status: number; code: string }) =>
    error.status === 503 && error.code === "ui_unavailable" && /after 4 tries: uiautomator found no window \(null root node\)/.test(error.message) && /screenshot/.test(error.message)
    && (error as Error & { reason?: string }).reason === "null_root");
});

test("a failed dump names its reason, and an /adb uiautomator call at the same time wins", async () => {
  const failWith = (stdout: string, adbDumping = () => false) => createUiReader({ adbDumping, sleep: async () => {},
    adb: async () => { throw Object.assign(new Error("exit 1"), { stdout, stderr: "" }); } }).read().then(() => "", (error: { reason?: string }) => error.reason);
  assert.equal(await failWith("UiAutomationService already registered"), "busy");
  assert.equal(await failWith("", ), "no_tree");
  assert.equal(await failWith("ERROR: null root node returned", () => true), "adb_dump");
});

test("parseUi reads single-quoted attributes, as Android writes text that has a double quote", () => {
  // Captured from a real dump on 3 Dec 2026 after typing a"b c into Settings search.
  const xml = `<hierarchy rotation="0"><node index="0" text='a"b c' resource-id="android:id/search_src_text" class="android.widget.EditText" package="com.android.settings" content-desc="" clickable="true" enabled="true" bounds="[0,0][100,100]" />`
    + `<node index="1" text="it&apos;s &quot;x&quot;" resource-id="" class="android.widget.TextView" package="com.android.settings" content-desc='say "hi"' clickable="false" enabled="true" bounds="[0,100][100,200]" /></hierarchy>`;
  const nodes = parseUi(xml)!.nodes as { text?: string; desc?: string }[];
  assert.equal(nodes[0]!.text, 'a"b c');
  assert.equal(nodes[1]!.text, `it's "x"`);
  assert.equal(nodes[1]!.desc, 'say "hi"');
});

test("the tree has no password text, and the size comes from wm size at the tree's rotation", async () => {
  const xml = (rotation: number) => `<hierarchy rotation="${rotation}"><node text="hunter2" resource-id="a:id/pw" class="android.widget.EditText" package="a" content-desc="" password="true" enabled="true" bounds="[0,0][100,100]" /></hierarchy>`;
  const read = (rotation: number, size: () => string) => createUiReader({ sleep: async () => {},
    adb: async (args: string[]) => args[1] === "wm" ? size() : xml(rotation) }).read();
  const size = "Physical size: 1080x2400\nOverride size: 720x1600\n";
  const upright = await read(0, () => size);
  assert.deepEqual([upright.width, upright.height], [720, 1600]);
  assert.ok(!JSON.stringify(upright).includes("hunter2"));
  assert.deepEqual(upright.nodes[0]!.flags, ["password"]);
  const turned = await read(1, () => size);
  assert.deepEqual([turned.width, turned.height], [1600, 720]);
  const unknown = await read(0, () => { throw new Error("offline"); });
  assert.equal(unknown.width, undefined);
  assert.equal(unknown.count, 1);
});

test("an open keyboard hides what is behind it, and its keys come last", () => {
  const node = (bounds: string, desc: string, clickable = true, text = "") =>
    `<node text="${text}" class="android.view.View" package="app" content-desc="${desc}" clickable="${clickable}" enabled="true" bounds="${bounds}">`;
  // The shape of the launcher search with Gboard on a 720x1440 phone, 15 Dec 2026.
  const app = `${node("[0,0][720,1440]", "Home")}${node("[20,100][700,200]", "Clock")}</node>${node("[518,843][652,939]", "Got it")}</node>${node("[604,1335][700,1431]", "Search settings")}</node></node>`;
  const keyboard = (bounds: string) => `<keyboard bounds="${bounds}">${node("[4,994][75,1095]", "q")}${node("[50,996][70,1020]", "", false, "1")}</node></node>`
    + `${node("[75,994][146,1095]", "", true)}${node("[90,1000][130,1080]", "", false, "w")}</node></node></keyboard>`;
  const read = (extra: string) => (parseUi(`<hierarchy rotation="0">${app}${extra}</hierarchy>`)!.nodes as { text?: string; desc?: string; bounds: number[] }[])
    .map(({ desc, text, bounds }) => [desc ?? text, ...bounds]);
  assert.deepEqual(read(keyboard("[0,890][720,1440]")), [["Home", 0, 0, 720, 890], ["Clock", 20, 100, 700, 200], ["Got it", 518, 843, 652, 890],
    ["q", 4, 994, 75, 1095], [undefined, 75, 994, 146, 1095], ["w", 90, 1000, 130, 1080]]);
  assert.equal(read("").length, 4, "with no keyboard, nothing is hidden");
  assert.deepEqual(read(keyboard("[300,1000][720,1440]")).slice(0, 3), [["Home", 0, 0, 720, 1440], ["Clock", 20, 100, 700, 200], ["Got it", 518, 843, 652, 939]],
    "a floating keyboard covers only the boxes under it");
  const count = (options: object) => parseUi(`<hierarchy rotation="0">${app}${keyboard("[0,890][720,1440]")}</hierarchy>`, options)!.count;
  assert.equal(count({ keys: false }), 3, "GET /ui has no keys");
  assert.equal(count({ keys: false, all: true }), 4, "all=1 has every node, also behind the keyboard");
});

test("the slow dump leaves out what the open keyboard covers, and gives nothing when its place is unknown", async () => {
  const node = (bounds: string, text: string) => `<node text="${text}" class="android.view.View" package="app" clickable="true" enabled="true" bounds="${bounds}" />`;
  const xml = `<hierarchy rotation="0">${node("[20,200][156,388]", "Maps")}${node("[20,1060][700,1172]", "Search on Maps")}</hierarchy>`;
  // The lines of `dumpsys window windows` on Android 16, 16 Dec 2026.
  const windows = (region: string, visible = true) => `WINDOW MANAGER WINDOWS\n  Window #5 Window{a1 u0 StatusBar}:\n    touchable region=SkRegion((0,0,720,48))\n    isVisible=true\n`
    + `  Window #6 Window{7ffc5f1 u0 InputMethod}:\n    touchable region=${region}\n    isOnScreen=${visible}\n    isVisible=${visible}\n  Window #7 Window{b2 u0 Launcher}:\n    isVisible=true\n`;
  const read = async (dumpsys: () => string, options = { keyboard: true }) => (await createUiReader({ sleep: async () => {},
    adb: async (args: string[]) => args[1] === "wm" ? "" : args[1]?.startsWith("dumpsys") ? dumpsys() : xml }).read(options)).nodes.map((n: { text?: string }) => n.text);
  assert.deepEqual(await read(() => windows("SkRegion((0,890,720,1440))")), ["Maps"]);
  assert.deepEqual(await read(() => windows("SkRegion((40,1392,680,1440))", false)), ["Maps", "Search on Maps"], "a hidden keyboard covers nothing");
  for (const unknown of [() => "", () => windows("changed"), () => { throw new Error("offline"); }]) await assert.rejects(read(unknown), { status: 503, reason: "keyboard" });
  assert.deepEqual(keyboardArea(windows("SkRegion((0,900,300,1400)(400,890,720,1440))")), [0, 890, 720, 1440]);
  assert.equal(keyboardArea(windows("SkRegion()")), null);
});

test("GET /ui turns Chrome's web page on again", async () => {
  const web = (page: string) => `<hierarchy rotation="0"><node text="" resource-id="com.android.chrome:id/compositor_view_holder" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="" bounds="[0,0][100,200]">`
    + `<node text="" resource-id="" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="Web View" bounds="[0,0][100,200]">${page}</node></node></hierarchy>`;
  const run = async (...after: string[]) => {
    let wakes = 0, dumps = 0;
    const tree = await createUiReader({ sleep: async () => {}, adb: async (args: string[]) => {
      if (args[1] === "wm") return "";
      if (args[1]!.startsWith("settings put")) { wakes++; return ""; }
      dumps++;
      return web(wakes ? after[Math.min(wakes, after.length) - 1]! : "");
    } }).read();
    return { wakes, dumps, start: JSON.stringify(tree).includes("Start") };
  };
  assert.deepEqual(await run('<node text="Start" resource-id="" class="android.widget.Button" content-desc="" clickable="true" bounds="[0,0][50,50]" />'), { wakes: 1, dumps: 2, start: true });
  assert.deepEqual(await run(""), { wakes: 1, dumps: 2, start: false });
  const webView = (inside: string) => `<node text="T" resource-id="" class="android.webkit.WebView" content-desc="" bounds="[0,0][100,200]">${inside}</node>`;
  const full = webView('<node text="Start" resource-id="" class="android.widget.Button" content-desc="" clickable="true" bounds="[0,0][50,50]" />');
  assert.deepEqual(await run(webView(""), "", full), { wakes: 3, dumps: 3, start: true }, "it came back empty: off and on again");
});
