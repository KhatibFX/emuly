// scrcpy 5.0.1 protocol. All integers are big endian.

/**
 * The scrcpy server version. The server refuses a client whose version string differs from its own,
 * so every spawn must pass exactly this, and phone/scripts/setup.sh must download this release
 * (lib/phone/phone-video.test.ts checks that). Change all of it together, and raise RUNNER_VERSION.
 */
export const SCRCPY_VERSION = "5.0.1";

/**
 * The adb arguments that start one scrcpy server from `jar`. Shared by the stream (scrcpy.mjs) and
 * paste (paste-text.mjs), so the version and the fixed part never drift apart.
 * @param {string} jar @param {number} scid @param {string[]} options
 */
export function scrcpyServerArgs(jar, scid, options) {
  return ["shell", `CLASSPATH=${jar}`, "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION, `scid=${scid.toString(16)}`, ...options];
}
// Browser packet flag bits: KEY = 1, CONFIG = 2, AUDIO = 4. AUDIO marks an Opus packet from the
// audio socket. Only viewers that ask for audio (?audio=1) get them: older pages reject flags > 3.
export const AUDIO = 4;
// 64 kbit/s Opus: clear speech and music, about 2% of the "auto" video bit rate.
export const AUDIO_BIT_RATE = 64_000;
// [max_size, max_fps, video_bit_rate]. scrcpy's max_size limits the LONG side, so 1080 on a
// 1080x2400 phone gives about 486x1080. That is right for the live view (less bandwidth and delay).
// bot: for agents that decode the feed (docs/live-feed-plan.md). 720 is enough to read a screen,
// and 30 fps keeps the encode cost low on the 4-core codespace while a game runs.
// auto: 60 fps, the same as scrcpy's own window, so swipes and scrolls look smooth. scrcpy sends a
// frame only when the screen changes, so a still screen costs nothing more. A slow network still
// falls back to saver (15 fps).
export const liveQualities = { auto: [1080, 60, 4_000_000], sharp: [1080, 30, 8_000_000], saver: [720, 15, 1_500_000], bot: [720, 30, 2_000_000] };
// native (recordings only): max_size=0 keeps the phone's real screen size, at up to 60 fps.
// It starts its own encoder, because no live viewer uses it.
export const qualities = { ...liveQualities, native: [0, 60, 12_000_000] };
const keys = {
  ...Object.fromEntries(Array.from({ length: 26 }, (_, i) => ["Key" + String.fromCharCode(65 + i), 29 + i])),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["Digit" + i, 7 + i])), wakeup: 224, home: 3, back: 4, recent: 187, volumeUp: 24, volumeDown: 25,
  Enter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: 4,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, PageUp: 92, PageDown: 93,
  Home: 122, End: 123 };
// pointerBase moves a viewer's pointer IDs (0-31) into its own range, so viewers that share one
// scrcpy session do not end each other's touches.
export function controlMessage(input, { pointerBase = 0 } = {}) {
  const integer = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
  if (!input || typeof input !== "object") throw new Error("Invalid input");
  const { type } = input;
  if (type === "rotate" || type === "keyframe") return Buffer.from([type === "rotate" ? 11 : 17]);
  if (type === "get-clipboard") {
    const copyKey = input.copyKey ?? 0;
    if (![0, 1, 2].includes(copyKey)) throw new Error("Invalid clipboard request");
    return Buffer.from([8, copyKey]);
  }
  if (type === "text" || type === "paste") {
    if (typeof input.text !== "string" || !input.text || Buffer.byteLength(input.text) > (type === "text" ? 300 : 8192)) throw new Error("Invalid text");
    const text = Buffer.from(input.text);
    const b = Buffer.alloc((type === "paste" ? 14 : 5) + text.length);
    b[0] = type === "paste" ? 9 : 1;
    if (type === "paste") b[9] = 1;
    b.writeUInt32BE(text.length, type === "paste" ? 10 : 1);
    text.copy(b, type === "paste" ? 14 : 5);
    return b;
  }
  if (type === "key") {
    if (!Object.hasOwn(keys, input.key) || !["down", "up", undefined].includes(input.action)) throw new Error("Invalid key");
    const meta = input.meta ?? 0;
    if (!integer(meta, 0x11003) || (meta & ~0x11003)) throw new Error("Invalid modifiers");
    const key = action => { const b = Buffer.alloc(14); b[1] = action; b.writeUInt32BE(keys[input.key], 2); b.writeUInt32BE(meta, 10); return b; };
    return input.action ? key(input.action === "down" ? 0 : 1) : Buffer.concat([key(0), key(1)]);
  }
  if (!["touch", "hover", "wheel"].includes(type) || !integer(input.width, 65535) || !integer(input.height, 65535) ||
      !input.width || !input.height || !integer(input.x, input.width - 1) || !integer(input.y, input.height - 1)) throw new Error("Invalid position");
  const pointerEvent = type === "touch" || type === "hover";
  const b = Buffer.alloc(pointerEvent ? 32 : 21);
  b[0] = pointerEvent ? 2 : 3;
  const offset = pointerEvent ? 10 : 1;
  b.writeUInt32BE(input.x, offset); b.writeUInt32BE(input.y, offset + 4);
  b.writeUInt16BE(input.width, offset + 8); b.writeUInt16BE(input.height, offset + 10);
  if (type === "touch") {
    if (!["down", "up", "move", "cancel"].includes(input.action) || !integer(input.pointer, 31)) throw new Error("Invalid touch");
    b[1] = { down: 0, up: 1, move: 2, cancel: 3 }[input.action];
    b.writeBigUInt64BE(BigInt(input.pointer + pointerBase), 2);
    b.writeUInt16BE(["up", "cancel"].includes(input.action) ? 0 : 65535, 22);
    // scrcpy 5.0.1 forgets a finger only after an "up". With a "cancel" alone, the next tap of another
    // finger is a second finger, and it fails. The "cancel" goes first, so the app does not see a tap.
    if (input.action === "cancel") {
      const up = Buffer.from(b);
      up[1] = 1;
      return Buffer.concat([b, up]);
    }
  } else if (type === "hover") {
    // A mouse with no button down, as scrcpy's own window sends it. Android answers hover only
    // from the mouse pointer ID (-1), never from a finger, so pointerBase does not apply.
    // Pressure and buttons stay 0. Actions: 7 = HOVER_MOVE, 10 = HOVER_EXIT.
    if (!["move", "exit"].includes(input.action)) throw new Error("Invalid hover");
    b[1] = input.action === "move" ? 7 : 10;
    b.writeBigUInt64BE(0xFFFFFFFFFFFFFFFFn, 2);
    // scrcpy 5.0.1 takes a HOVER_EXIT for a finger that stays down, and Android then drops every later
    // touch. An action button other than the primary one (2 = secondary) makes it a mouse event.
    if (input.action === "exit") b.writeUInt32BE(2, 24);
  } else {
    if (![input.dx, input.dy].every(n => Number.isFinite(n) && Math.abs(n) <= 16)) throw new Error("Invalid wheel");
    b.writeInt16BE(Math.round(input.dx / 16 * 32767), 13); b.writeInt16BE(Math.round(input.dy / 16 * 32767), 15);
  }
  return b;
}

// Handles split/coalesced TCP chunks. scrcpy sends 12-byte packet headers.
export class ScrcpyPackets {
  buffer = Buffer.alloc(0);
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const packets = [];
    while (this.buffer.length >= 12) {
      const size = this.buffer.readUInt32BE(8);
      if (!size || size > 8 * 1024 * 1024) throw new Error("Invalid video packet");
      if (this.buffer.length < size + 12) break;
      const flags = this.buffer.readBigUInt64BE();
      // Browser header: flags u8 (config=2,key=1), pts u64, runner send time f64 milliseconds.
      const header = Buffer.alloc(17);
      // 5.0.1 header: bit 63 session (off with send_stream_meta=false), 62 config, 61 key, PTS u61.
      header[0] = Number(flags >> 61n & 3n);
      header.writeBigUInt64BE(flags & 0x1fffffffffffffffn, 1);
      header.writeDoubleBE(Date.now(), 9);
      packets.push(Buffer.concat([header, this.buffer.subarray(12, 12 + size)]));
      this.buffer = this.buffer.subarray(12 + size);
    }
    return packets;
  }
}

// Device messages arrive on the control socket without a common header:
// clipboard is type + u32 length + UTF-8 text; ack is type + u64; UHID output is type + u16 id + u16 length + bytes.
const DEVICE_CLIPBOARD_MAX = 262_144;
export class DeviceMessages {
  buffer = Buffer.alloc(0);
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages = [];
    while (this.buffer.length) {
      const type = this.buffer[0];
      if (type === 0) {
        if (this.buffer.length < 5) break;
        const size = this.buffer.readUInt32BE(1);
        if (size > DEVICE_CLIPBOARD_MAX) throw new Error("Invalid device message");
        if (this.buffer.length < size + 5) break;
        messages.push({ type: "clipboard", text: this.buffer.toString("utf8", 5, 5 + size) });
        this.buffer = this.buffer.subarray(5 + size);
      } else if (type === 1) {
        if (this.buffer.length < 9) break;
        messages.push({ type: "clipboard-ack", sequence: Number(this.buffer.readBigUInt64BE(1)) });
        this.buffer = this.buffer.subarray(9);
      } else if (type === 2) {
        if (this.buffer.length < 5) break;
        const size = this.buffer.readUInt16BE(3);
        if (this.buffer.length < size + 5) break;
        this.buffer = this.buffer.subarray(5 + size);
      } else {
        throw new Error("Unknown device message");
      }
    }
    return messages;
  }
}
