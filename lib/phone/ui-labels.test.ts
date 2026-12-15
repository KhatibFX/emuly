import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_ELEMENTS, MAX_LABEL, screenElements, type UiNode } from "./ui-labels.ts";

const box = (over: Partial<UiNode>): UiNode => ({ class: "View", bounds: [0, 0, 100, 100], ...over });
const labels = (nodes: unknown[]) => screenElements(nodes, 1000, 2000).map(element => element.label);

test("a label is the description, then the text, then the id of an element that can be used", () => {
  assert.deepEqual(labels([
    box({ desc: "Compose", text: "x", id: "a:id/b", flags: ["clickable"] }),
    box({ text: "Inbox\n 2" }),
    box({ id: "a:id/compose_button", flags: ["clickable"] }),
    box({ id: "a:id/container" }),
    box({ text: "Name", class: "EditText", flags: ["clickable"] }),
  ]), ["Compose", "Inbox 2", "compose button", "Name, text field"]);
});

test("a password field never shows its text, also from an old runner", () => {
  assert.deepEqual(labels([box({ text: "hunter2", desc: "hunter2", class: "EditText", flags: ["password", "clickable"] })]), ["Password field"]);
});

test("a row takes the text inside it once, and a nested control stays its own element", () => {
  assert.deepEqual(labels([
    box({ bounds: [0, 100, 1000, 300], flags: ["clickable"] }),
    box({ text: "Wi-Fi", bounds: [50, 120, 400, 180] }),
    box({ text: "Connected", bounds: [50, 190, 400, 250] }),
    box({ desc: "Wi-Fi on", class: "Switch", bounds: [800, 120, 950, 250], flags: ["clickable", "checkable", "checked"] }),
    box({ text: "Below", bounds: [0, 300, 1000, 400] }),
  ]), ["Wi-Fi, Connected", "Wi-Fi on, switch", "Below"]);
});

const toggle = (over: Partial<UiNode>) => box({ id: "a:id/switchWidget", class: "Switch", flags: ["checkable"], ...over });

test("a switch with no name takes the title of its own row", () => {
  assert.deepEqual(labels([
    box({ bounds: [0, 100, 1000, 300], flags: ["clickable"] }),
    box({ text: "Automatic time zone", bounds: [50, 120, 700, 180] }),
    box({ text: "Uses mobile networks", bounds: [50, 190, 700, 250] }),
    toggle({ bounds: [800, 120, 950, 250] }),
    box({ bounds: [0, 300, 1000, 500], flags: ["clickable"] }),
    toggle({ bounds: [50, 320, 150, 450] }),
    box({ text: "Use location", bounds: [200, 320, 700, 380] }),
  ]), ["Automatic time zone, Uses mobile networks", "Automatic time zone, switch", "Use location", "Use location, switch"]);
});

test("a switch keeps its id as the label when its title is not clear", () => {
  const last = (nodes: UiNode[]) => labels(nodes).at(-1);
  const title = box({ text: "Title", bounds: [50, 120, 400, 180] });
  // Two switches in one row, a text above with no row, and a clickable background around all.
  assert.equal(last([box({ bounds: [0, 100, 1000, 300], flags: ["clickable"] }), title,
    toggle({ bounds: [500, 120, 600, 250] }), toggle({ bounds: [800, 120, 950, 250] })]), "switchWidget, switch");
  assert.equal(last([title, toggle({ bounds: [800, 190, 950, 250] })]), "switchWidget, switch");
  assert.equal(last([box({ bounds: [0, 0, 1000, 2000], flags: ["clickable"] }), title, toggle({ bounds: [800, 120, 950, 250] })]), "switchWidget, switch");
});

test("a clickable background does not take the text of the whole screen", () => {
  assert.deepEqual(labels([box({ bounds: [0, 0, 1000, 2000], flags: ["clickable"] }), box({ text: "Hello" })]), ["Hello"]);
});

test("a background goes below the elements that it covers, also when it comes later in the tree", () => {
  assert.deepEqual(labels([box({ desc: "Date", flags: ["clickable"] }), box({ desc: "Home", bounds: [0, 0, 1000, 1900] }), box({ desc: "Phone" })]),
    ["Home", "Date", "Phone"]);
});

test("positions are percentages of the screen, cut at its edges, and state is kept", () => {
  assert.deepEqual(screenElements([
    box({ text: "A", bounds: [-100, 500, 500, 1000], flags: ["checkable", "disabled"] }),
    box({ text: "Off screen", bounds: [0, 2000, 100, 2100] }),
    null, { text: "no bounds" },
  ], 1000, 2000), [{ label: "A", left: 0, top: 25, width: 50, height: 25, pressed: false, disabled: true }]);
});

test("labels and the list have a limit", () => {
  const long = screenElements([box({ text: "x".repeat(500), class: "EditText" })], 1000, 2000)[0]!.label;
  assert.equal(long.length, MAX_LABEL);
  assert.ok(long.endsWith("…, text field"));
  assert.equal(labels(Array.from({ length: 400 }, () => box({ text: "a" }))).length, MAX_ELEMENTS);
});
