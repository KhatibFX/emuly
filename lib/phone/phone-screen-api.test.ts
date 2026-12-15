import { test } from "node:test";
import assert from "node:assert/strict";
import { createPhoneElementsApi, createPhoneScreenApi } from "./phone-screen-api.ts";

test("screen routes enforce session, ownership, readiness, origin, and input bounds before runner access", async () => {
  let identity: { id: number } | null = null;
  let state = "running", android = "ready", calls = 0;
  const api = createPhoneScreenApi({ user: async () => identity,
    phone: (user, id) => user === 1 && id === "phone-aaaa" ? { state, android_state: android } : undefined,
    runner: async () => { calls++; return Response.json({ ok: true }); } });
  const request = (input: unknown, origin = "https://emuly.test") => new Request("https://emuly.test/app/phones/phone-aaaa/screen.png", {
    method: "POST", headers: { "Content-Type": "application/json", origin }, body: JSON.stringify(input) });
  assert.equal((await api(request({}), "phone-aaaa")).status, 401);
  identity = { id: 2 };
  assert.equal((await api(request({}), "phone-aaaa")).status, 404);
  identity = { id: 1 };
  state = "stopped";
  assert.equal((await api(request({}), "phone-aaaa")).status, 409);
  state = "running"; android = "booting";
  assert.equal((await api(request({}), "phone-aaaa")).status, 409);
  android = "ready";
  assert.equal((await api(request({ type: "key", key: "home" }, "https://foreign.test"), "phone-aaaa")).status, 403);
  for (const input of [{ type: "tap", x: -1, y: 1 }, { type: "tap", x: 1.5, y: 1 }, { type: "key", key: "shell" }, null]) {
    assert.equal((await api(request(input), "phone-aaaa")).status, 400);
  }
  assert.equal((await api(request({ text: "x".repeat(2000) }), "phone-aaaa")).status, 413);
  assert.equal(calls, 0);
  assert.equal((await api(request({ type: "tap", x: 0, y: 10000 }), "phone-aaaa")).status, 200);
  assert.equal((await api(request({ type: "key", key: "back" }), "phone-aaaa")).status, 200);
  assert.equal(calls, 2);
});

test("screens return only PNG bytes with private no-store headers, and hide upstream errors", async () => {
  let invalid = false;
  const bytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
  const api = createPhoneScreenApi({ user: async () => ({ id: 1 }),
    phone: () => ({ state: "running", android_state: "ready" }), runner: async () => {
      if (invalid) throw new Error("synthetic-private-token");
      return new Response(bytes, { headers: { "Content-Type": "image/png", "X-Github-Token": "synthetic-private-token" } });
    } });
  const request = new Request("https://emuly.test/screen.png");
  const response = await api(request, "phone-aaaa");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("X-Github-Token"), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  invalid = true;
  const failure = await api(request, "phone-aaaa");
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /synthetic-private-token/);
});

test("the preview card asks the runner for a quarter-scale PNG; other values get the full PNG", async () => {
  const queries: unknown[] = [];
  const bytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
  const api = createPhoneScreenApi({ user: async () => ({ id: 1 }),
    phone: () => ({ state: "running", android_state: "ready" }),
    runner: async (_user, _id, _path, _body, query) => { queries.push(query); return new Response(bytes, { headers: { "Content-Type": "image/png" } }); } });
  for (const search of ["?size=thumb", "", "?size=huge", "?scale=0.01"]) {
    assert.equal((await api(new Request(`https://emuly.test/screen.png${search}`), "phone-aaaa")).status, 200);
  }
  assert.deepEqual(queries, [{ scale: "0.25" }, undefined, undefined, undefined]);
});

test("the elements route checks the session, the page origin, the owner and readiness before the runner", async () => {
  let identity: { id: number } | null = null, android = "ready", calls = 0;
  let query: Record<string, string> = {};
  let reply = () => Response.json({ width: 100, height: 200, nodes: [{ text: "Gmail", bounds: [0, 0, 50, 50] }] });
  const api = createPhoneElementsApi({ user: async () => identity,
    phone: (user, id) => user === 1 && id === "phone-aaaa" ? { state: "running", android_state: android } : undefined,
    runner: async (_user, _id, path, _body, sent) => { calls++; assert.equal(path, "/ui"); query = sent; return reply(); } });
  const get = (site: string | null = "same-origin", id = "phone-aaaa", search = "") =>
    api(new Request(`https://emuly.test/app/phones/${id}/ui${search}`, { headers: site ? { "sec-fetch-site": site } : {} }), id);
  assert.equal((await get()).status, 401);
  identity = { id: 1 };
  for (const site of ["cross-site", "same-site", "none", null]) assert.equal((await get(site)).status, 403);
  assert.equal((await get("same-origin", "phone-bbbb")).status, 404);
  android = "booting";
  assert.equal((await get()).status, 409);
  assert.equal(calls, 0);
  android = "ready";
  const ok = await get();
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await ok.json(), { width: 100, height: 200, elements: [{ label: "Gmail", left: 0, top: 0, width: 50, height: 25 }] });
  assert.deepEqual(query, { live: "1" });
  // The page sends the screen it has. A value that is not a version never reaches the runner.
  const seen = "0123456789abcdef";
  reply = () => Response.json({ version: seen, unchanged: true });
  assert.deepEqual(await (await get("same-origin", "phone-aaaa", `?seen=${seen}`)).json(), { unchanged: true });
  assert.deepEqual(query, { live: "1", seen, wait: "8000" });
  await get("same-origin", "phone-aaaa", `?seen=${seen}&after=input`);
  assert.deepEqual(query, { live: "1", seen, wait: "2000" });
  await get("same-origin", "phone-aaaa", "?seen=x%26all%3D1");
  assert.deepEqual(query, { live: "1" });
  const code = async () => { const response = await get(); return [response.status, (await response.json() as { error: string }).error]; };
  reply = () => Response.json({ nodes: [] });
  assert.deepEqual(await code(), [503, "runner_update_required"]);
  reply = () => Response.json({ message: "busy", errorCode: "ui_unavailable" }, { status: 503 });
  assert.deepEqual(await code(), [503, "ui_unavailable"]);
  reply = () => { throw new Error("offline"); };
  assert.deepEqual(await code(), [502, "request_failed"]);
});
