// A UI reader that stays connected to Android, so one read takes milliseconds and not 2 s.
// ui-live.mjs decides when it is open.
//
// It is a small Java program (phone/ui-reader/UiReader.java), started with app_process like scrcpy.
// It opens no port: requests and answers use the stdin and stdout of this adb connection, so no app in
// the phone can ask it for the screen. It leaves Android's UiAutomation after 0.3 s with no read, so other
// tools can connect. The program leaves password text out, and stops when stdin closes.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UI_READER_JAR } from "./ui-reader-jar.mjs";

const JAR_PATH = "/data/local/tmp/emuly-ui-reader.jar";
const START_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 1_500;
const MAX_XML_BYTES = 16 * 1024 * 1024;

/** Splits the reader's stdout into messages: { type: "ready" }, { type: "error", id, text } and { type: "ok", id, width, height, xml }. */
export class ReaderMessages {
  #buffer = Buffer.alloc(0);
  push(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const messages = [];
    for (;;) {
      const end = this.#buffer.indexOf(10);
      if (end < 0) break;
      const [type, id, ...rest] = this.#buffer.toString("utf8", 0, end).trim().split(" ");
      if (type === "ok") {
        const [width, height, bytes] = rest.map(Number);
        if (!(width > 0 && height > 0 && bytes >= 0 && bytes <= MAX_XML_BYTES)) throw new Error("Invalid UI reader answer");
        if (this.#buffer.length < end + 1 + bytes) break;
        messages.push({ type, id, width, height, xml: this.#buffer.toString("utf8", end + 1, end + 1 + bytes) });
        this.#buffer = this.#buffer.subarray(end + 1 + bytes);
        continue;
      }
      if (type === "ready" || type === "error") messages.push({ type, id, text: rest.join(" ") });
      else throw new Error("Invalid UI reader answer");
      this.#buffer = this.#buffer.subarray(end + 1);
    }
    return messages;
  }
}

async function pushJar(adb) {
  const directory = await mkdtemp(join(tmpdir(), "emuly-ui-"));
  try {
    const file = join(directory, "ui-reader.jar");
    await writeFile(file, Buffer.from(UI_READER_JAR, "base64"));
    await adb(["push", file, JAR_PATH], { timeout: 10_000 });
  } finally { await rm(directory, { recursive: true, force: true }).catch(() => {}); }
}

/** Start the reader. Returns { read(), close(), closed }. read() gives { width, height, xml }. */
export async function openUiSession({ adb, ADB, SERIAL }) {
  await pushJar(adb);
  const child = spawn(ADB, ["-s", SERIAL, "shell", "-T", `CLASSPATH=${JAR_PATH} exec app_process / dev.emuly.UiReader`], { stdio: ["pipe", "pipe", "ignore"] });
  const messages = new ReaderMessages(), waiting = new Map();
  let lastId = 0;
  const session = { closed: false };
  const exited = new Promise(resolve => { child.once("exit", resolve); child.once("error", resolve); });
  const ended = () => {
    session.closed = true;
    for (const { reject } of waiting.values()) reject(new Error("UI reader stopped"));
    waiting.clear();
  };
  void exited.then(ended);
  child.stdin.on("error", () => {});
  // It leaves UiAutomation when stdin closes. Wait for that: the caller can start another tool next.
  session.close = async () => {
    ended();
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), CLOSE_TIMEOUT_MS);
    await exited;
    clearTimeout(timer);
  };
  const answer = (id, timeoutMs) => new Promise((resolve, reject) => {
    if (session.closed) return reject(new Error("UI reader stopped"));
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error("UI reader timed out")); }, timeoutMs);
    waiting.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
  });
  child.stdout.on("data", chunk => {
    let list;
    try { list = messages.push(chunk); } catch { void session.close(); return; }
    for (const message of list) {
      const id = message.type === "ready" ? "ready" : message.id, request = waiting.get(id);
      waiting.delete(id);
      if (message.type === "error") request?.reject(Object.assign(new Error(`UI reader: ${message.text}`), { busy: message.text === "busy" }));
      else request?.resolve(message);
    }
  });
  try { await answer("ready", START_TIMEOUT_MS); }
  catch (error) { await session.close(); throw error; }
  session.read = () => {
    const id = String(++lastId), result = answer(id, READ_TIMEOUT_MS);
    if (!session.closed) child.stdin.write(`${id}\n`);
    return result;
  };
  return session;
}
