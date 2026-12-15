import test from "node:test";
import assert from "node:assert/strict";
import { browserAgentKey, deviceCookieValue, parseDeviceCookie } from "./browser-agent.ts";

const KEY = `emuly_key_${"a".repeat(43)}`;
const DEVICE = `emuly_dc_${"b".repeat(43)}`;

test("the agent cookie counts only on same-origin or typed requests, so a cross-site page cannot use it", () => {
  const at = (site?: string) => new Headers(site ? { "sec-fetch-site": site } : {});
  assert.equal(browserAgentKey(KEY, at("same-origin")), KEY);
  assert.equal(browserAgentKey(KEY, at("none")), KEY);
  for (const site of ["cross-site", "same-site", undefined]) assert.equal(browserAgentKey(KEY, at(site)), null, String(site));
  assert.equal(browserAgentKey("emuly_key_short", at("same-origin")), null);
  assert.equal(browserAgentKey(undefined, at("same-origin")), null);
});

test("the device cookie keeps the user code for the page and the device code for the server", () => {
  assert.deepEqual(parseDeviceCookie(deviceCookieValue("ABCD-2345", DEVICE)), { userCode: "ABCD-2345", deviceCode: DEVICE });
  assert.equal(parseDeviceCookie(`ABCD-2345.${KEY}`), null);
  assert.equal(parseDeviceCookie("ABCD-2345"), null);
  assert.equal(parseDeviceCookie(undefined), null);
});
