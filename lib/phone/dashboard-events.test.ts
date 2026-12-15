import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../data/async-database.ts";
import { migrateHosted } from "../data/hosted-migrations.ts";
import { eventStream, HEARTBEAT } from "../shared/event-stream.ts";
import { changeKey, dashboardEventReader } from "./dashboard-events.ts";

const session = { id: "test-session", userId: 1, expiresAt: "9999-01-01T00:00:00.000Z" };

async function fixture(t: { after(callback: () => void): void }) {
  const database = createClient({ url: "file::memory:" });
  t.after(() => database.close());
  await migrateHosted(database);
  await database.executeMultiple(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, github_id, login, token_cipher, token_scopes, created_at, last_seen_at)
    VALUES (1, 1, 'fixture', X'00', 'codespace', '2026-11-08', '2026-11-08'),
      (2, 2, 'other', X'00', 'codespace', '2026-11-08', '2026-11-08');
    INSERT INTO sessions (id, user_id, created_at, expires_at)
    VALUES ('test-session', 1, '2026-11-08', '9999-01-01T00:00:00.000Z');
  `);
  return database;
}

const createPhone = `INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at)
  VALUES ('phone-aaaa', 1, 'fixture-space', 'fixture/template', 'fixture-machine', 'stopped', '2026-11-08')`;

async function dashboardStream(t: { after(callback: () => void): void }) {
  const database = await fixture(t);
  const queries = { count: 0 };
  const read = dashboardEventReader({ execute: statement => {
    queries.count++;
    return database.execute(statement);
  } }, session);
  let poll = Promise.withResolvers<void>();
  const stream = eventStream(new Request("https://example.test/app/events"), async () => {
    await poll.promise;
    poll = Promise.withResolvers<void>();
    return read();
  }, { intervalMs: 0 });
  const reader = stream.body!.getReader();
  t.after(() => reader.cancel());
  const frame = async () => {
    poll.resolve();
    const result = await reader.read();
    return result.done ? undefined : new TextDecoder().decode(result.value);
  };
  const snapshot = async () => JSON.parse((await frame())!.slice(6));
  /** A poll that finds nothing to send costs one query. */
  const quiet = async () => {
    const before = queries.count;
    assert.equal(await frame(), ": heartbeat\n\n");
    assert.equal(queries.count - before, 1);
  };
  return { database, frame, snapshot, quiet };
}

test("dashboard sends a snapshot for each change a page shows", async t => {
  const { database, snapshot, quiet } = await dashboardStream(t);
  assert.deepEqual((await snapshot()).phones, []);
  await quiet();

  await database.execute(createPhone);
  assert.equal((await snapshot()).phones[0].state, "stopped");
  await database.execute("UPDATE phones SET state = 'running', android_state = 'ready'");
  assert.equal((await snapshot()).phones[0].android_state, "ready");
  await database.execute("UPDATE phones SET last_activity_at = '2026-11-08'");
  assert.equal((await snapshot()).phones[0].last_activity_at, "2026-11-08");
  await database.execute("INSERT INTO phone_setup_attempts (phone_id, failed, attempt_id) VALUES ('phone-aaaa', 1, 'attempt')");
  assert.equal((await snapshot()).phones[0].setup_failed, 1);
  await database.execute("DELETE FROM phone_setup_attempts");
  assert.equal((await snapshot()).phones[0].setup_failed, 0);
  await database.execute("INSERT OR IGNORE INTO phone_keeps (phone_id, phase, requested_at) VALUES ('phone-aaaa', 'starting', '2026-11-08')");
  assert.equal((await snapshot()).phones[0].keeping, 1);
  await database.execute("DELETE FROM phone_keeps");
  assert.equal((await snapshot()).phones[0].keeping, 0);
  await database.execute("UPDATE phones SET state = 'stopped', android_state = 'idle'");
  assert.equal((await snapshot()).phones[0].state, "stopped");
});

test("dashboard skips the payload read for writes a page does not show", async t => {
  const { database, snapshot, quiet } = await dashboardStream(t);
  await database.execute(createPhone);
  await snapshot();
  await database.executeMultiple(`
    UPDATE phones SET agent_device_token_hash = 'changed', state = state;
    INSERT INTO phone_setup_attempts (phone_id, failed, attempt_id) VALUES ('phone-aaaa', 0, 'attempt');
    INSERT INTO user_syncs (user_id, next_at) VALUES (1, 0);
    UPDATE user_syncs SET error = NULL, next_at = 1, synced_at = 1 WHERE user_id = 1;
    INSERT INTO events (user_id, ts, kind, message) VALUES (2, '2026-11-08', 'step', 'Other user');
  `);
  await quiet();
});

test("dashboard sends a sync error when it appears and when it clears, not for a sync time alone", async t => {
  const { database, snapshot, quiet } = await dashboardStream(t);
  await database.execute("INSERT INTO user_syncs (user_id, next_at, synced_at) VALUES (1, 0, 1)");
  await snapshot();
  await database.execute("UPDATE user_syncs SET error = '{\"kind\":\"other\"}' WHERE user_id = 1");
  assert.deepEqual((await snapshot()).syncError, { kind: "other" });
  await database.execute("UPDATE user_syncs SET synced_at = synced_at + 1, error = error");
  await quiet();
  await database.execute("UPDATE user_syncs SET error = NULL WHERE user_id = 1");
  assert.equal((await snapshot()).syncError, null);
});

test("dashboard moves its change key for an event without a new page version, and ends with the session", async t => {
  const { database, frame, snapshot } = await dashboardStream(t);
  await database.execute(createPhone);
  const first = await snapshot();
  await database.execute("INSERT INTO events (id, phone_id, user_id, ts, kind, message) VALUES (10, 'phone-aaaa', 1, '2026-11-08', 'step', 'event')");
  // The idle baseline advances even when the page version is unchanged and no render is needed.
  const event = await snapshot();
  assert.notEqual(event.changeKey, first.changeKey);
  assert.equal(event.version, first.version);
  await database.execute("DELETE FROM phones WHERE id = 'phone-aaaa'");
  const deleted = await snapshot();
  assert.deepEqual(deleted.phones, []);
  assert.equal(deleted.events, undefined);

  await database.execute("DELETE FROM sessions WHERE id = 'test-session'");
  assert.equal(await frame(), undefined);
});

test("dashboard rereads after a committed write during the snapshot and ignores a rollback", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  let writeDuringRead = true;
  const read = dashboardEventReader({ execute: async statement => {
    const result = await database.execute(statement);
    if (writeDuringRead && typeof statement !== "string" && statement.sql.includes("FROM phones WHERE")) {
      writeDuringRead = false;
      await database.execute("UPDATE phones SET state = 'running'");
    }
    return result;
  } }, session);

  const before = await read();
  assert.ok(before && before !== HEARTBEAT);
  assert.equal(before.phones[0].state, "stopped");
  const after = await read();
  assert.ok(after && after !== HEARTBEAT);
  assert.equal(after.phones[0].state, "running");

  const tx = await database.transaction("write");
  try {
    await tx.execute("UPDATE phones SET state = 'stopped'");
    await tx.rollback();
  } finally { tx.close(); }
  assert.equal(await read(), HEARTBEAT);
  await database.execute("DELETE FROM users WHERE id = 1");
  assert.equal(await read(), undefined);
  assert.equal((await database.execute("SELECT user_id FROM user_changes WHERE user_id = 1")).rows.length, 0);
});

const adb = (id: number, action: object, phone = "phone-aaaa", user = 1, at = "2026-11-08") => ({
  sql: "INSERT INTO events (id, phone_id, user_id, ts, kind, message, meta) VALUES (?, ?, ?, ?, 'adb', 'adb', ?)",
  args: [id, phone, user, at, JSON.stringify({ action })],
});
const tap = { type: "tap", x: 1, y: 2 };

function phoneReader(database: Awaited<ReturnType<typeof fixture>>, options: { display?: () => Promise<{ width: number; height: number } | null> } = {}) {
  const clock = { now: 0 };
  let displayCalls = 0;
  const read = dashboardEventReader(database, session, {
    phoneId: "phone-aaaa", now: () => clock.now,
    readDisplay: async () => { displayCalls++; return options.display ? options.display() : null; },
  });
  const next = async () => {
    const value = await read();
    assert.ok(value && value !== HEARTBEAT && "actions" in value);
    return value;
  };
  return { read, next, clock, displayCalls: () => displayCalls };
}

test("the phone stream sends only new actions of its own phone, and only after a version change", async t => {
  const database = await fixture(t);
  await database.executeMultiple(`${createPhone};
    INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at)
      VALUES ('phone-bbbb', 1, 'b-space', 'fixture/template', 'fixture-machine', 'stopped', '2026-11-08'),
        ('phone-cccc', 2, 'c-space', 'fixture/template', 'fixture-machine', 'stopped', '2026-11-08');`);
  await database.execute(adb(1, tap));
  const { read, next } = phoneReader(database);

  assert.deepEqual((await next()).actions, [], "an action from before the stream is not sent");
  assert.equal(await read(), HEARTBEAT, "a quiet tab reads nothing more");

  await database.execute(adb(2, { type: "key", key: "back" }));
  await database.execute(adb(3, tap, "phone-bbbb"));
  await database.execute(adb(4, tap, "phone-cccc", 2));
  await database.execute(`INSERT INTO events (id, phone_id, user_id, ts, kind, message, meta)
    VALUES (5, 'phone-aaaa', 1, 'x', 'adb', 'adb', '{"action":{"type":"bad"}}')`);
  assert.deepEqual((await next()).actions, [{ id: 2, at: "2026-11-08", action: { type: "key", key: "back" } }]);
  assert.equal(await read(), HEARTBEAT);

  await database.execute(adb(6, { type: "text" }));
  assert.deepEqual((await next()).actions.map(item => item.id), [6], "the cursor skips what was sent");

  const dashboard = await dashboardEventReader(database, session)();
  assert.ok(dashboard && dashboard !== HEARTBEAT);
  assert.equal("actions" in dashboard, false, "the dashboard without a phone gets no actions");
});

test("another user's phone id gives no actions", async t => {
  const database = await fixture(t);
  await database.execute(`INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at)
    VALUES ('phone-aaaa', 2, 'other', 'fixture/template', 'fixture-machine', 'running', '2026-11-08')`);
  const { next } = phoneReader(database);
  await next();
  await database.execute(adb(7, tap, "phone-aaaa", 2));
  await database.execute("INSERT INTO events (user_id, ts, kind, message) VALUES (1, 'x', 'step', 'bump')");
  assert.deepEqual((await next()).actions, []);
});

test("a resumed phone stream sends only the newest recent batch after its cursor", async t => {
  const database = await fixture(t);
  await database.execute(createPhone.replace("'stopped'", "'running'"));
  await database.execute("UPDATE phones SET display_size = '1080x2400' WHERE id = 'phone-aaaa'");
  await database.execute(adb(1, tap));
  const now = Date.parse("2026-11-09T00:00:00.000Z");
  const phone = { phoneId: "phone-aaaa", now: () => now, readDisplay: async () => null };
  const initial = await dashboardEventReader(database, session, phone)();
  assert.ok(initial && initial !== HEARTBEAT && "actions" in initial);
  assert.deepEqual(initial.actions, []);

  const recent = (id: number) => adb(id, tap, "phone-aaaa", 1, "2026-11-08T23:59:55.000Z");
  await database.batch(Array.from({ length: 60 }, (_, index) => recent(2 + index)), "write");
  await database.execute(adb(62, tap));
  const resumed = dashboardEventReader(database, session, { ...phone, afterActionId: initial.actionCursor });
  const replay = await resumed();
  assert.ok(replay && replay !== HEARTBEAT && "actions" in replay);
  assert.deepEqual(replay.actions.map(action => action.id), Array.from({ length: 50 }, (_, index) => 12 + index));
  assert.equal(replay.actionCursor, 62);
  assert.equal(await resumed(), HEARTBEAT);

  await database.execute(recent(63));
  const live = await resumed();
  assert.ok(live && live !== HEARTBEAT && "actions" in live);
  assert.deepEqual(live.actions.map(action => action.id), [63]);
});

test("a burst over the batch limit is read again on the next tick, in order", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  const { read, next } = phoneReader(database);
  await next();
  await database.batch(Array.from({ length: 60 }, (_, index) => adb(100 + index, tap)), "write");
  const first = (await next()).actions.map(item => item.id);
  const second = (await next()).actions.map(item => item.id);
  assert.equal(first.length, 50);
  assert.deepEqual([...first, ...second], Array.from({ length: 60 }, (_, index) => 100 + index));
  assert.equal(await read(), HEARTBEAT);
});

test("the phone stream reads fast while an agent acts, then at 1.5 s for 5 min while the phone runs", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  const { read, next, clock } = phoneReader(database);
  await next();
  assert.equal(read.nextDelay(4000), 4000, "a stopped phone keeps the normal rules");
  await database.execute("UPDATE phones SET state = 'running'");
  await next();
  assert.equal(read.nextDelay(4000), 4000, "a running phone with no agent action keeps the normal rules");
  await database.execute(adb(9, tap));
  await next();
  assert.equal(read.nextDelay(1500), 400);
  clock.now = 29_999;
  assert.equal(read.nextDelay(4000), 400);
  clock.now = 30_000;
  assert.equal(read.nextDelay(4000), 1500);
  clock.now = 299_999;
  assert.equal(read.nextDelay(4000), 1500);
  clock.now = 300_000;
  assert.equal(read.nextDelay(4000), 4000, "5 min after the last action the quiet rules apply again");

  const dashboard = dashboardEventReader(database, session);
  await dashboard();
  assert.equal(dashboard.nextDelay(4000), 4000, "the dashboard keeps its own timing");
});

test("the display size is read from the runner once, stored, and retried at most each 60 s", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  let size: { width: number; height: number } | null = null;
  const { next, clock, displayCalls } = phoneReader(database, { display: async () => size });
  await next();

  await database.execute(adb(20, { type: "key", key: "home" }));
  assert.equal((await next()).display, null);
  assert.equal(displayCalls(), 0, "only a tap or a swipe needs the size");

  await database.execute(adb(21, tap));
  assert.equal((await next()).display, null, "a runner failure shows chips");
  await database.execute(adb(22, tap));
  await next();
  assert.equal(displayCalls(), 1, "no second runner call within 60 s");

  size = { width: 1080, height: 2400 };
  clock.now = 60_000;
  await database.execute(adb(23, tap));
  assert.deepEqual((await next()).display, size);
  assert.equal((await database.execute("SELECT display_size FROM phones")).rows[0]!.display_size, "1080x2400");

  // An agent ran `wm size 600x1200`: the column is cleared, and the next tap reads at once (no 60 s wait).
  size = { width: 600, height: 1200 };
  clock.now = 61_000;
  await database.execute("UPDATE phones SET display_size = NULL");
  await database.execute(adb(26, tap));
  assert.deepEqual((await next()).display, size);

  const fresh = phoneReader(database, { display: async () => { throw new Error("must not call"); } });
  await fresh.next();
  await database.execute(adb(24, tap));
  assert.deepEqual((await fresh.next()).display, size, "a new stream uses the stored size");

  await database.execute("UPDATE phones SET display_size = NULL");
  await database.execute(adb(25, { type: "text" }));
  assert.equal((await fresh.next()).display, null, "a cleared size is not sent");
});

test("storing the display size does not change the dashboard version", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  const read = dashboardEventReader(database, session);
  await read();
  await database.execute("UPDATE phones SET display_size = '720x1280'");
  assert.equal(await read(), HEARTBEAT);
});

test("a failed snapshot keeps the last successfully read dashboard version", async t => {
  const database = await fixture(t);
  let failSnapshot = false;
  const read = dashboardEventReader({ execute: statement => {
    if (failSnapshot && typeof statement !== "string" && statement.sql.includes("SELECT error FROM user_syncs")) {
      return Promise.reject(new Error("snapshot failed"));
    }
    return database.execute(statement);
  } }, session);

  assert.ok(await read());
  await database.execute(createPhone);
  failSnapshot = true;
  await assert.rejects(read(), /snapshot failed/);
  failSnapshot = false;
  const retry = await read();
  assert.ok(retry && retry !== HEARTBEAT);
  assert.equal(retry.phones[0].id, "phone-aaaa");
});

test("an install push sends installs with the same version; a quiet poll costs one query", async t => {
  const database = await fixture(t);
  await database.executeMultiple(`${createPhone.replace("'stopped'", "'running'")};
    INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at)
      VALUES ('phone-bbbb', 2, 'other-space', 'fixture/template', 'fixture-machine', 'running', '2026-11-08');`);
  let calls = 0;
  const read = dashboardEventReader({ execute: statement => { calls++; return database.execute(statement); } }, session);
  const first = await read();
  assert.ok(first && first !== HEARTBEAT);
  assert.deepEqual(first.installs, {});

  const push = async (phone: string, user: number, stage: string) => database.batch([
    { sql: `INSERT INTO phone_app_installs (phone_id, user_id, operation_id, seq, created_at, state, received_at) VALUES (?, ?, 'op', 1, 'c', ?, 0)
      ON CONFLICT(phone_id) DO UPDATE SET state = excluded.state`, args: [phone, user, JSON.stringify({ id: "op", stage })] },
    { sql: `INSERT INTO user_changes (user_id, version, install_version) VALUES (?, 0, 1)
      ON CONFLICT(user_id) DO UPDATE SET install_version = user_changes.install_version + 1`, args: [user] },
  ], "write");
  await push("phone-aaaa", 1, "installing");
  await push("phone-bbbb", 2, "failed");
  let before = calls;
  const next = await read();
  assert.ok(next && next !== HEARTBEAT);
  assert.equal(next.version, first.version, "the page does not render again");
  assert.deepEqual(next.installs, { "phone-aaaa": { id: "op", stage: "installing" } }, "never another user's install");
  assert.equal(calls - before, 3, "only the auth query and the installs and links reads");
  assert.equal(next.phones, first.phones, "the phone list is reused");

  before = calls;
  assert.equal(await read(), HEARTBEAT);
  assert.equal(calls - before, 1);
});

test("a links push sends links with the same version, only for this user's running phones", async t => {
  const database = await fixture(t);
  await database.executeMultiple(`${createPhone};
    UPDATE phones SET state = 'running' WHERE id = 'phone-aaaa';
    INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at)
      VALUES ('phone-bbbb', 2, 'other-space', 'fixture/template', 'fixture-machine', 'running', '2026-11-08');`);
  const read = dashboardEventReader(database, session);
  const first = await read();
  assert.ok(first && first !== HEARTBEAT);
  assert.deepEqual(first.links, {});
  const summary = { links: [{ port: 3000, route: "ssh", open: true }], egress: { mode: "direct", port: null, lock: false, laptop_connected: null, udp: "open" } };
  for (const [phone, user] of [["phone-aaaa", 1], ["phone-bbbb", 2]] as const) {
    await database.batch([
      { sql: "INSERT INTO phone_links_state (phone_id, seq, body, updated_at) VALUES (?, 1, ?, 'now')", args: [phone, JSON.stringify(summary)] },
      { sql: `INSERT INTO user_changes (user_id, version, install_version) VALUES (?, 0, 1)
        ON CONFLICT(user_id) DO UPDATE SET install_version = user_changes.install_version + 1`, args: [user] },
    ], "write");
  }
  const next = await read();
  assert.ok(next && next !== HEARTBEAT);
  assert.equal(next.version, first.version, "the page does not render again");
  assert.deepEqual(next.links, { "phone-aaaa": summary }, "never another user's links");
  assert.equal(await read(), HEARTBEAT);
});

const step = (id: number, phone = "phone-aaaa", user = 1) => ({
  sql: "INSERT INTO events (id, phone_id, user_id, ts, kind, message) VALUES (?, ?, ?, '2026-11-08T10:00:00Z', 'step', ?)",
  args: [id, phone, user, `step ${id}`],
});

test("an agent adb row keeps the version and comes once as a log row of its own phone", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  await database.execute(createPhone.replaceAll("phone-aaaa", "phone-bbbb").replace("fixture-space", "other-space"));
  await database.execute(step(1));
  const { next, read } = phoneReader(database);
  const first = await next();
  assert.deepEqual(first.log, [], "rows from before the stream are never sent");

  await database.execute(adb(2, tap));
  await database.execute(step(3, "phone-bbbb"));
  const second = await next();
  assert.equal(second.version, first.version, "an adb row does not render the page");
  assert.deepEqual(second.log.map(row => row.id), [2]);

  await database.execute(step(4));
  await database.execute(step(5));
  assert.deepEqual((await next()).log.map(row => row.id), [5, 4], "newest first, each row once");
  assert.equal(await read(), HEARTBEAT);
});

test("two streams over the same data send the same version", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  await database.execute("INSERT INTO user_syncs (user_id, next_at, error) VALUES (1, 0, '{\"kind\":\"other\",\"message\":\"m\"}')");
  const a = await dashboardEventReader(database, session)();
  const b = await phoneReader(database).next();
  assert.ok(a && a !== HEARTBEAT);
  assert.equal(a.version, b.version);
  await database.execute("UPDATE phones SET state = 'running'");
  const c = await dashboardEventReader(database, session)();
  assert.ok(c && c !== HEARTBEAT);
  assert.notEqual(c.version, a.version);
});

test("a stopped phone's last install is not sent", async t => {
  const database = await fixture(t);
  await database.execute(createPhone);
  await database.execute({ sql: `INSERT INTO phone_app_installs (phone_id, user_id, operation_id, seq, created_at, state, received_at)
    VALUES ('phone-aaaa', 1, 'op', 1, 'c', ?, 0)`, args: [JSON.stringify({ id: "op", stage: "installing" })] });
  const read = dashboardEventReader(database, session);
  const stopped = await read() as { installs: Record<string, unknown> };
  assert.deepEqual(stopped.installs, {});
  await database.execute("UPDATE phones SET state = 'running'");
  const running = await read() as { installs: Record<string, unknown> };
  assert.deepEqual(Object.keys(running.installs), ["phone-aaaa"]);
});

test("the stream leaves out a links row from before the phone's last start", async t => {
  const database = await fixture(t);
  const summary = { links: [{ port: 3000, route: "ssh", open: true }], egress: { mode: "direct", port: null, lock: false, laptop_connected: null, udp: "open" } };
  await database.executeMultiple(`${createPhone};
    UPDATE phones SET state = 'running', last_started_at = '2026-11-29T12:00:00.000Z' WHERE id = 'phone-aaaa';
    INSERT INTO phone_links_state (phone_id, seq, body, updated_at) VALUES ('phone-aaaa', 1, '${JSON.stringify(summary)}', '2026-11-29T11:00:00.000Z');`);
  const read = dashboardEventReader(database, session);
  const first = await read();
  assert.ok(first && first !== HEARTBEAT);
  assert.deepEqual(first.links, {}, "the old run's port 3000 is not shown");
  await database.batch([
    { sql: "UPDATE phone_links_state SET updated_at = '2026-11-29T12:00:05.000Z' WHERE phone_id = 'phone-aaaa'", args: [] },
    { sql: `INSERT INTO user_changes (user_id, version, install_version) VALUES (1, 0, 1)
      ON CONFLICT(user_id) DO UPDATE SET install_version = user_changes.install_version + 1`, args: [] },
  ], "write");
  const next = await read();
  assert.ok(next && next !== HEARTBEAT);
  assert.deepEqual(next.links, { "phone-aaaa": summary }, "the runner's push for this run is shown");
});

test("a browser agent reads live events with its key, until the key is revoked, expired or used for another user", async t => {
  const database = await fixture(t);
  await database.execute(`INSERT INTO agent_keys (id, user_id, name, key_hash, created_at, expires_at)
    VALUES (5, 1, 'Agent browser sign-in', 'hash-5', '2026-11-08', '9999-01-01T00:00:00.000Z'),
           (6, 1, 'Agent browser sign-in', 'hash-6', '2026-11-08', '2026-11-09T00:00:00.000Z')`);
  assert.equal(typeof await changeKey(database, { id: "agent:5", userId: 1 }), "string");
  assert.equal(await changeKey(database, { id: "agent:5", userId: 2 }), undefined, "another user");
  assert.equal(await changeKey(database, { id: "agent:6", userId: 1 }), undefined, "expired");
  await database.execute("UPDATE agent_keys SET revoked_at = '2026-11-10' WHERE id = 5");
  assert.equal(await changeKey(database, { id: "agent:5", userId: 1 }), undefined, "revoked");
});
