import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ReaderMessages } from "../../phone/runner/ui-session.mjs";
import { SOURCE_SHA256 } from "../../phone/runner/ui-reader-jar.mjs";

const xml = "<hierarchy rotation=\"0\"><node text=\"Wi‑Fi\" /></hierarchy>";

test("UI reader answers are split by byte length, however the bytes arrive", () => {
  const stream = Buffer.from(`ready\nok 1 720 1440 ${Buffer.byteLength(xml)}\n${xml}error 2 IllegalStateException\n`);
  const expected = [["ready", undefined], ["ok", xml], ["error", undefined]];
  for (const size of [1, 7, stream.length]) {
    const messages = new ReaderMessages(), got: { type: string; xml?: string }[] = [];
    for (let at = 0; at < stream.length; at += size) got.push(...messages.push(stream.subarray(at, at + size)));
    assert.deepEqual(got.map(message => [message.type, message.xml]), expected);
  }
  assert.throws(() => new ReaderMessages().push(Buffer.from("Exception in thread main\n")), /Invalid/);
  assert.throws(() => new ReaderMessages().push(Buffer.from("ok 1 720 1440 99999999999\n")), /Invalid/);
});

test("the UI reader jar was built from the current UiReader.java", () => {
  const source = readFileSync("phone/ui-reader/UiReader.java", "utf8").replace(/\r\n/g, "\n");
  assert.equal(createHash("sha256").update(source).digest("hex"), SOURCE_SHA256, "Run phone/ui-reader/build.sh");
});
