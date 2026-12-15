import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import https from "node:https";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createApps } from "../../phone/runner/apps.mjs";
import { apkUrl, downloadApk } from "../../phone/runner/apk-download.mjs";

test("APK downloads reject unsafe protocols and private destinations before consuming bytes", async () => {
  for (const url of ["http://example.com/a.apk", "https://user:pass@example.com/a.apk", "https://example.com:8443/a.apk", "https://example.com/a.apk#fragment", "file:///tmp/a.apk"])
    assert.throws(() => apkUrl(url));
  assert.equal(apkUrl("https://example.com/download?token=private").protocol, "https:");
  for (const ip of ["127.0.0.1", "10.0.2.2", "169.254.169.254", "100.100.100.200", "192.168.0.1", "[::1]", "[::ffff:127.0.0.1]", "[2001:db8::1]", "[2002:7f00:1::]", "[fc00::1]"])
    await assert.rejects(downloadApk(`https://${ip}/app.apk`, { signal: new AbortController().signal, maxBytes: 100, write: async () => { assert.fail("Private targets cannot supply APK bytes"); } }), /public addresses/);
});
test("A link to a web page fails as web_page before any byte is written; an APK with a wrong type still downloads", async () => {
  const get = async (contentType: string, body: string, encoded = false, status = 200) => {
    let written = "";
    await downloadApk("https://example.com/app", { signal: new AbortController().signal, maxBytes: 1000,
      write: async (bytes: Buffer) => { written += bytes.toString(); },
      download: (async (_url: string, { onResponse, write }: { onResponse: (info: object) => void; write: (bytes: Buffer, total: null) => Promise<void> }) => {
        onResponse({ status, contentType, encoded }); await write(Buffer.from(body), null);
        return { url: "", bytes: body.length, contentType };
      }) as never }).catch(error => { assert.equal(written, "", "a refused page writes nothing"); throw error; });
    return written;
  };
  const webPage = { code: "web_page", message: "This link returned a web page. Download the APK, then upload it." };
  await assert.rejects(get("text/html; charset=utf-8", "<!-- store --><html>"), webPage);
  await assert.rejects(get("application/octet-stream", "\n<!DOCTYPE html><html>"), webPage);
  await assert.rejects(get("text/html", "\x1f\x8b", true), webPage, "a compressed page");
  for (const status of [401, 403, 406]) await assert.rejects(get("text/html", "PK", false, status), webPage, `a store page with ${status}`);
  assert.equal(await get("text/html", "PK", false, 404), "PK", "a 404 page goes on to the status check of safeDownload");
  assert.equal(await get("text/html", "PK\x03\x04apk"), "PK\x03\x04apk");
  assert.equal(await get("application/octet-stream", "PK\x03\x04apk"), "PK\x03\x04apk");
});
test("the real downloader: a store page is web_page for each status, and 1-byte chunks keep an APK", async () => {
  const real = https.request;
  const get = async (status: number, type: string, chunks: string[], encoding?: string) => {
    https.request = ((_url: unknown, _options: unknown, done: (response: unknown) => void) => {
      const response = Object.assign(Readable.from(chunks.map(chunk => Buffer.from(chunk))), { statusCode: status,
        headers: { "content-type": type, ...(encoding ? { "content-encoding": encoding } : {}) } });
      return Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {}, end: () => setImmediate(done, response) });
    }) as never;
    syncBuiltinESMExports();
    let written = "";
    await downloadApk("https://93.184.216.34/a", { signal: new AbortController().signal, maxBytes: 1000, write: async (bytes: Buffer) => { written += bytes.toString(); } });
    return written;
  };
  try {
    for (const status of [200, 401, 403, 406]) await assert.rejects(get(status, "text/html", ["<html>"]), { code: "web_page" }, String(status));
    await assert.rejects(get(200, "text/html", ["zipped"], "gzip"), { code: "web_page" });
    await assert.rejects(get(404, "text/html", ["<html>"]), { code: "download_failed" });
    await assert.rejects(get(200, "application/octet-stream", ["PK"], "gzip"), { code: "encoded_download" });
    await assert.rejects(get(200, "application/octet-stream", []), { code: "empty_apk" });
    await assert.rejects(get(200, "text/html", ["<", "html>"]), { code: "web_page" });
    assert.equal(await get(200, "text/html", ["P", "K", "rest"]), "PKrest");
    assert.equal(await get(200, "application/octet-stream", ["x"]), "x", "a 1-byte file still reaches the APK check");
  } finally { https.request = real; syncBuiltinESMExports(); }
});
test("APK chunks are idempotent, preserve byte order, reject conflicts and produce the actual file digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "apps-test-"));
  try {
    const apps = await createApps({ root, sdk: "/unavailable-sdk", run: async () => { throw new Error("Inspection unavailable"); },
      adb: async () => "", booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() });
    const key = randomUUID();
    const created = await apps.create({ source: "upload", key, filename: "test.apk", totalBytes: 6 });
    assert.equal((await apps.create({ source: "upload", key, filename: "test.apk", totalBytes: 6 })).id, created.id);
    await assert.rejects(apps.create({ source: "upload", key, filename: "other.apk", totalBytes: 6 }));
    const put = (value: string, offset: number) => apps.content(created.id, Buffer.from(value), offset, createHash("sha256").update(value).digest("hex"));
    assert.equal((await put("abc", 0)).bytesReceived, 3);
    assert.equal((await put("abc", 0)).bytesReceived, 3);
    await assert.rejects(put("def", 0));
    await assert.rejects(apps.complete(created.id));
    assert.equal((await put("def", 3)).bytesReceived, 6);
    const completed = await apps.complete(created.id);
    assert.equal(completed.sha256, createHash("sha256").update("abcdef").digest("hex"));
    assert.equal(completed.stage, "validating");
    await apps.cancel(created.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Runner restart expires incomplete uploads and raises seq; cancellation frees phone admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "apps-restart-"));
  const deps = { root, sdk: "/unavailable-sdk", run: async () => "", adb: async () => "", booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() };
  try {
    const apps = await createApps(deps);
    const operation = await apps.create({ source: "upload", key: randomUUID(), filename: "test.apk", totalBytes: 5 });
    await assert.rejects(apps.create({ source: "upload", key: randomUUID(), filename: "next.apk", totalBytes: 5 }),
      (error: { code: string; active: Record<string, unknown> }) => {
        assert.equal(error.code, "operation_active");
        assert.deepEqual([error.active.id, error.active.stage, error.active.bytesReceived, error.active.key], [operation.id, "uploading", 0, undefined]);
        return true;
      });
    const recovered = await createApps(deps);
    assert.equal(recovered.status(operation.id).stage, "expired");
    assert.equal(recovered.status(operation.id).seq, operation.seq + 1, "seq is stored, so the expiry raises it past the old value");
    const next = await recovered.create({ source: "upload", key: randomUUID(), filename: "next.apk", totalBytes: 5 });
    assert.equal((await recovered.cancel(next.id)).stage, "cancelled");
    const final = await recovered.create({ source: "upload", key: randomUUID(), filename: "final.apk", totalBytes: 5 });
    await recovered.cancel(final.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Installation only succeeds after Android confirms its version; committed installs cannot be cancelled", { timeout: 30_000 }, async () => {
  for (const confirms of [true, false]) {
    const directory = await mkdtemp(join(tmpdir(), "apps-install-"));
    let release!: () => void;
    const installing = new Promise<void>(resolve => { release = resolve; });
    let installed = false;
    try {
      const sdk = join(directory, "sdk");
      await mkdir(join(sdk, "build-tools", "36.0.0"), { recursive: true });
      const apps = await createApps({ root: join(directory, "operations"), sdk,
        run: async (command: string, args: string[]) => {
          if (command === "readlink") return "/usr/lib/jvm/java-21-openjdk/bin/java\n";
          if (args.includes("summary")) return "com.example.fixture 2 1.1\n";
          if (args.includes("min-sdk")) return "23\n";
          return "";
        },
        adb: async (args: string[]) => {
          if (args[0] === "install") { await installing; installed = true; return "Success\n"; }
          return `package:com.example.fixture versionCode:${installed && confirms ? 2 : 1}\n`;
        }, booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() });
      const operation = await apps.create({ source: "upload", key: randomUUID(), filename: "fixture.apk", totalBytes: 3 });
      await apps.content(operation.id, Buffer.from("apk"), 0, createHash("sha256").update("apk").digest("hex"));
      await apps.complete(operation.id);
      const waitFor = async (done: () => boolean) => {
        for (let attempt = 0; attempt < 1000; attempt++) {
          if (done()) return;
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        assert.fail("Installation did not reach the expected state");
      };
      await waitFor(() => apps.status(operation.id).stage === "installing");
      await assert.rejects(apps.cancel(operation.id), /cannot be cancelled/);
      release();
      await waitFor(() => ["succeeded", "interrupted"].includes(apps.status(operation.id).stage));
      assert.equal(apps.status(operation.id).stage, confirms ? "succeeded" : "interrupted");
      assert.equal(apps.status(operation.id).canCancel, false);
    } finally { release(); await rm(directory, { recursive: true, force: true }); }
  }
});
test("A URL install on empty staging is accepted: the staging quota holds one full-size APK", async () => {
  const root = await mkdtemp(join(tmpdir(), "apps-test-"));
  try {
    const apps = await createApps({ root, sdk: "/unavailable-sdk", run: async () => { throw new Error("Inspection unavailable"); },
      adb: async () => "", booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() });
    // Before the fix, this threw 507 staging_full on every phone, because MAX_APK (1 GiB) > the 512 MiB quota.
    const created = await apps.create({ source: "url", key: randomUUID(), url: "https://example.invalid/app.apk" });
    assert.equal(created.stage, "downloading");
    await apps.cancel(created.id).catch(() => {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Each save raises seq, seq survives a restart, and onChange gets each stage without breaking installs", async () => {
  const root = await mkdtemp(join(tmpdir(), "apps-seq-"));
  const seen: { stage: string; seq: number }[] = [];
  const deps = { root, sdk: "/unavailable-sdk", run: async () => { throw new Error("Inspection unavailable"); }, adb: async () => "",
    booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() };
  try {
    const apps = await createApps({ ...deps, onChange: (view: { stage: string; seq: number }) => { seen.push({ stage: view.stage, seq: view.seq }); } });
    const created = await apps.create({ source: "upload", key: randomUUID(), filename: "test.apk", totalBytes: 3 });
    assert.equal(created.seq, 1);
    await apps.content(created.id, Buffer.from("abc"), 0, createHash("sha256").update("abc").digest("hex"));
    assert.equal((await apps.complete(created.id)).stage, "validating");
    await apps.cancel(created.id);
    const seqs = seen.map(item => item.seq);
    assert.deepEqual(seqs, seqs.map((_, index) => index + 1), "seq rises by one on each save");
    assert.deepEqual([...new Set(seen.map(item => item.stage))].slice(0, 2), ["uploading", "validating"]);

    // A new runner on the same folder; restart seq is proved in the next test.
    const throwing = await createApps({ ...deps, onChange: () => { throw new Error("push broke"); } });
    const next = await throwing.create({ source: "upload", key: randomUUID(), filename: "next.apk", totalBytes: 3 });
    assert.equal(next.stage, "uploading", "an onChange that throws does not break create");
    await throwing.content(next.id, Buffer.from("abc"), 0, createHash("sha256").update("abc").digest("hex"));
    assert.equal((await throwing.complete(next.id)).stage, "validating", "nor complete");
    await throwing.cancel(next.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("apps/open finds the launcher activity, also for an app with two launcher activities", async () => {
  const google = "com.google.android.googlequicksearchbox";
  const launchers: Record<string, string> = {
    "com.one": "com.one/.Main\n",
    // Real output shape for the Google app: two launcher activities. resolve-activity returned the chooser here.
    [google]: `${google}/com.google.android.apps.gsa.searchnow.VoiceSearchActivity\n${google}/com.google.android.apps.gsa.searchnow.SearchActivity\n`,
    "com.none": "No activities found\n",
    "com.other": "com.elsewhere/.Main\n",
  };
  const started: string[] = [];
  const adb = async (args: string[]) => {
    const line = args.join(" ");
    if (line.includes("list packages")) return `package:${args.at(-1)} versionCode:1\n`;
    if (line.includes("query-activities")) return launchers[args.at(-1)!] ?? "";
    if (line.includes("am start")) { started.push(args.at(-1)!); return "Status: ok\n"; }
    return "";
  };
  const root = await mkdtemp(join(tmpdir(), "apps-open-"));
  try {
    const apps = await createApps({ root, sdk: "/unavailable-sdk", run: async () => "", adb, booted: async () => true,
      exclusive: async (work: () => Promise<unknown>) => work() });
    assert.equal((await apps.open("com.one")).component, "com.one/.Main");
    assert.equal((await apps.open(google)).component, `${google}/com.google.android.apps.gsa.searchnow.VoiceSearchActivity`);
    assert.deepEqual(started, ["'com.one/.Main'", `'${google}/com.google.android.apps.gsa.searchnow.VoiceSearchActivity'`]);
    await assert.rejects(apps.open("com.none"), (error: { status?: number; code?: string }) => error.status === 409);
    await assert.rejects(apps.open("com.other"), (error: { status?: number }) => error.status === 409);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("A repeat install with the same sha256 reuses the kept APK; chunks still work, and a wrong sha256 fails", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "apps-cache-"));
  try {
    const sdk = join(directory, "sdk");
    await mkdir(join(sdk, "build-tools", "36.0.0"), { recursive: true });
    let installs = 0;
    const apps = await createApps({ root: join(directory, "operations"), sdk,
      run: async (command: string, args: string[]) => {
        if (command === "readlink") return "/usr/lib/jvm/java-21-openjdk/bin/java\n";
        if (args.includes("summary")) return "com.example.fixture 2 1.1\n";
        if (args.includes("min-sdk")) return "23\n";
        return "";
      },
      adb: async (args: string[]) => {
        if (args[0] === "install") { installs++; return "Success\n"; }
        return `package:com.example.fixture versionCode:${installs ? 2 : 1}\n`;
      }, booted: async () => true, exclusive: async (work: () => Promise<unknown>) => work() });
    const sha256 = createHash("sha256").update("apk").digest("hex");
    const settled = async (id: string) => {
      for (let attempt = 0; attempt < 2000 && !["succeeded", "failed", "interrupted"].includes(apps.status(id).stage); attempt++)
        await new Promise(resolve => setTimeout(resolve, 1));
      return apps.status(id);
    };
    const upload = async (declared?: string) => {
      const operation = await apps.create({ source: "upload", key: randomUUID(), filename: "fixture.apk", totalBytes: 3, ...(declared ? { sha256: declared } : {}) });
      return operation;
    };
    // The first install has no kept copy, so it sends chunks.
    const first = await upload(sha256);
    assert.equal(first.cached, undefined);
    await apps.content(first.id, Buffer.from("apk"), 0, sha256);
    await apps.complete(first.id);
    assert.equal((await settled(first.id)).stage, "succeeded");
    // Same sha256: the answer offers the kept copy, and complete with no chunks installs it.
    const repeat = await upload(sha256);
    assert.equal(repeat.cached, true);
    assert.match(repeat.hint, /complete/);
    await apps.complete(repeat.id);
    assert.equal((await settled(repeat.id)).stage, "succeeded");
    assert.equal(installs, 2);
    // The agent may still send the chunks.
    const again = await upload(sha256);
    assert.equal(again.cached, true);
    await apps.content(again.id, Buffer.from("apk"), 0, sha256);
    await apps.complete(again.id);
    assert.equal((await settled(again.id)).stage, "succeeded");
    // No sha256: no offer. A sha256 that does not match the bytes fails.
    assert.equal((await upload()).cached, undefined);
    await apps.cancel(apps.list().operations[0].id);
    const wrong = await upload("0".repeat(64));
    await apps.content(wrong.id, Buffer.from("apk"), 0, sha256);
    assert.equal((await apps.complete(wrong.id)).errorCode, "digest_mismatch");
    await assert.rejects(apps.create({ source: "upload", key: randomUUID(), filename: "fixture.apk", totalBytes: 3, sha256: "ABC" }), /sha256/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
