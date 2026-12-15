import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { daemonPolicy, findOnPath, forwardHeaders, info, policyJson,
  proxyArguments, proxyEnv, removeDeadDaemonState } from "../../phone/runner/agent-device-proxy.mjs";
// These tests need POSIX paths, file modes or a shell script, so they skip on Windows.
const posixOnly = { skip: process.platform === "win32" };

test("the daemon policy allows one emulator and denies device lifecycle commands", () => {
  assert.deepEqual(JSON.parse(policyJson()), {
    version: 1,
    devices: { allow: [{ serial: "emulator-5554" }] },
    commands: { deny: ["boot", "shutdown"] },
    capabilities: { deny: ["device-shutdown"] },
  });
  assert.deepEqual(daemonPolicy("other-serial").devices.allow, [{ serial: "other-serial" }]);
  // The daemon accepts only its own keys: anything extra rejects the file at startup.
  assert.deepEqual(Object.keys(daemonPolicy()).sort(), ["capabilities", "commands", "devices", "version"]);
});

test("runner to local daemon hop: forwarding drops hop-by-hop and runner-credential headers but keeps message headers", () => {
  assert.deepEqual(forwardHeaders({
    host: "127.0.0.1:8790", connection: "keep-alive", "keep-alive": "timeout=5", "transfer-encoding": "chunked",
    upgrade: "h2c", te: "trailers", trailer: "x-checksum", "proxy-authorization": "secret", "proxy-connection": "keep-alive",
    "x-phone-secret": "runner-secret", cookie: "session=1", "x-github-token": "gho_x", forwarded: "for=1.2.3.4",
    "x-forwarded-for": "1.2.3.4", "x-forwarded-host": "a.test", "x-real-ip": "1.2.3.4", "content-type": "application/json", "content-length": "42",
    authorization: "Bearer client-token", "x-request-id": "abc",
  }), { "content-type": "application/json", "content-length": "42", authorization: "Bearer client-token", "x-request-id": "abc" });
});

test("the proxy reports disabled before it is started", () => {
  const state = info();
  assert.equal(state.ready, false);
  assert.equal(state.token, null);
});

test("the proxy is spawned on loopback with the runner token and a private state dir", () => {
  const args = proxyArguments({ token: "t0ken", stateDir: "/home/ubuntu/.emuly-agent-device" });
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(args[args.indexOf("--daemon-auth-token") + 1], "t0ken");
  assert.equal(args[args.indexOf("--state-dir") + 1], "/home/ubuntu/.emuly-agent-device");
});

test("the daemon sees the SDK on PATH, the SDK roots, and no idle reap", posixOnly, () => {
  const env = proxyEnv("/opt/android-sdk", { PATH: "/usr/bin", HOME: "/home/ubuntu" });
  assert.equal(env.PATH, ["/opt/android-sdk/platform-tools", "/opt/android-sdk/emulator", "/usr/bin"].join(delimiter));
  assert.equal(env.ANDROID_HOME, "/opt/android-sdk");
  assert.equal(env.ANDROID_SDK_ROOT, "/opt/android-sdk");
  // 0 disables the detached daemon's idle reap (Agent Device's default is 5 minutes).
  assert.equal(env.AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS, "0");
  assert.equal(env.HOME, "/home/ubuntu", "the rest of the environment is passed through");
  // An empty PATH still yields a PATH that starts with the SDK dirs.
  assert.equal(proxyEnv("/sdk", {}).PATH, ["/sdk/platform-tools", "/sdk/emulator"].join(delimiter));
});

test("state of a daemon that is gone is removed, state of a live one stays", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-device-state-"));
  const proc = join(root, "proc"), stateDir = join(root, "state"), lock = join(stateDir, "daemon.lock");
  const addProcess = async (pid: number, tgid: number, cmdline: string) => {
    await mkdir(join(proc, String(pid)), { recursive: true });
    await writeFile(join(proc, String(pid), "status"), `Name:\tx\nTgid:\t${tgid}\nPid:\t${pid}\n`);
    await writeFile(join(proc, String(pid), "cmdline"), cmdline);
  };
  const after = async (pid: unknown) => {
    await mkdir(lock, { recursive: true });
    await writeFile(join(stateDir, "daemon.json"), JSON.stringify({ pid }));
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid }));
    removeDeadDaemonState(stateDir, proc);
    return (await readdir(stateDir)).sort();
  };
  const daemon = "node\0/lib/node_modules/agent-device/dist/src/internal/daemon.js\0";
  const kept = ["daemon.json", "daemon.lock"];
  try {
    await addProcess(10, 10, daemon);
    await addProcess(11, 10, daemon); // a thread: it has the same command line as its process
    await addProcess(12, 12, "qemu-system-x86_64\0");
    assert.deepEqual(await after(99), kept, "without /proc there is no proof");
    await mkdir(join(proc, "self"));
    assert.deepEqual(await after(10), kept, "a live daemon");
    assert.deepEqual(await after("x"), kept, "no usable number");
    for (const pid of [99, 11, 12]) assert.deepEqual(await after(pid), [], `nothing, a thread or another program: ${pid}`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("PATH lookup finds only executable files", posixOnly, async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-device-path-"));
  try {
    assert.equal(findOnPath("agent-device", root), null);
    const binary = join(root, "agent-device");
    await writeFile(binary, "#!/bin/sh\nexit 0\n");
    assert.equal(findOnPath("agent-device", root), null, "a non-executable file is not a command");
    await chmod(binary, 0o755);
    assert.equal(findOnPath("agent-device", `${join(root, "missing")}:${root}`), binary);
  } finally { await rm(root, { recursive: true, force: true }); }
});
