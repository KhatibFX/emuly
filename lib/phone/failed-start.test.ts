import { test } from "node:test";
import assert from "node:assert/strict";
import { failedToStart } from "./failed-start.ts";

test("only a phone whose create failed, with no codespace, failed to start", () => {
  assert.equal(failedToStart({ state: "error", codespace_name: "pending:phone-bold-yak" }), true);
  // It ran before and then failed: a real codespace that may hold the user's data.
  assert.equal(failedToStart({ state: "error", codespace_name: "emuly-bold-yak-x7" }), false);
  // Still being created: not failed yet.
  assert.equal(failedToStart({ state: "creating", codespace_name: "pending:phone-bold-yak" }), false);
  for (const state of ["booting", "running", "stopping", "stopped", "deleted"]) {
    assert.equal(failedToStart({ state, codespace_name: "emuly-bold-yak-x7" }), false, state);
  }
  assert.equal(failedToStart({ state: "error" }), false);
  assert.equal(failedToStart({ state: "error", codespace_name: null }), false);
});
