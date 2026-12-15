/** Turns the runner's UI tree (phone/runner/ui-tree.mjs) into labelled boxes for the phone page. Pure. */

export type UiNode = { text?: string; desc?: string; id?: string; class?: string; bounds: number[]; flags?: string[] };
/** left, top, width and height are percentages of the screen. */
export type ScreenElement = { label: string; left: number; top: number; width: number; height: number; pressed?: boolean; disabled?: boolean };

export const MAX_ELEMENTS = 150;
export const MAX_LABEL = 120;
/** A clickable box larger than this part of the screen is a background, not a row or a card. */
const MAX_ROW_AREA = 1 / 3;
const ACTIONS = ["clickable", "long_clickable", "checkable"];
const ROLES: Record<string, string> = { EditText: "text field", AutoCompleteTextView: "text field", Switch: "switch", SwitchCompat: "switch",
  ToggleButton: "switch", CheckBox: "checkbox", RadioButton: "radio button", SeekBar: "slider" };

const has = (node: UiNode, flag: string) => node.flags?.includes(flag) ?? false;
const actionable = (node: UiNode) => ACTIONS.some(flag => has(node, flag));
const clean = (text: string) => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
const ownText = (node: UiNode) => has(node, "password") ? "Password field" : clean(node.desc || node.text || "");
const idText = (node: UiNode) => clean((node.id?.split("/").at(-1) ?? "").replaceAll("_", " "));
const inside = (a: number[], b: number[]) => a[0]! >= b[0]! && a[1]! >= b[1]! && a[2]! <= b[2]! && a[3]! <= b[3]!;
const area = (b: number[]) => (b[2]! - b[0]!) * (b[3]! - b[1]!);
const percent = (part: number, whole: number) => Math.round(part / whole * 100_000) / 1000;
const isNode = (node: unknown): node is UiNode => {
  const bounds = (node as UiNode | null)?.bounds;
  return Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite);
};

/**
 * The tree order stays: a child comes after its parent, so the page puts the child on top, as Android does.
 * Backgrounds go first, below all else: the launcher's "Home" area comes after the widget that it covers.
 * A clickable row with no text of its own takes the text inside it ("Wi-Fi, Connected").
 */
export function screenElements(input: unknown[], screenWidth: number, screenHeight: number): ScreenElement[] {
  if (!(screenWidth > 0 && screenHeight > 0)) return [];
  const nodes = input.filter(isNode), used = new Set<UiNode>(), elements: ScreenElement[] = [], backgrounds: ScreenElement[] = [];
  for (const [index, node] of nodes.entries()) {
    if (elements.length + backgrounds.length >= MAX_ELEMENTS) break;
    if (used.has(node)) continue;
    const [x1, y1] = [Math.max(0, node.bounds[0]!), Math.max(0, node.bounds[1]!)];
    const [x2, y2] = [Math.min(screenWidth, node.bounds[2]!), Math.min(screenHeight, node.bounds[3]!)];
    if (x2 <= x1 || y2 <= y1) continue;
    let name = ownText(node);
    const maxRow = screenWidth * screenHeight * MAX_ROW_AREA, background = area([x1, y1, x2, y2]) > maxRow;
    if (!name && actionable(node)) {
      name = (!background ? takeText(nodes, index, used) || rowTitle(nodes, index, maxRow) : "") || idText(node);
    }
    if (!name) continue;
    const role = has(node, "password") ? undefined : ROLES[node.class?.split(".").at(-1) ?? ""];
    const suffix = role ? `, ${role}` : "", room = MAX_LABEL - suffix.length;
    (background ? backgrounds : elements).push({ label: (name.length > room ? `${name.slice(0, room - 1)}…` : name) + suffix,
      left: percent(x1, screenWidth), top: percent(y1, screenHeight), width: percent(x2 - x1, screenWidth), height: percent(y2 - y1, screenHeight),
      ...(has(node, "checkable") ? { pressed: has(node, "checked") } : {}), ...(has(node, "disabled") ? { disabled: true } : {}) });
  }
  return [...backgrounds, ...elements];
}

/** The text of the plain nodes inside nodes[index]. They are marked as used, so each text is listed once. */
function takeText(nodes: UiNode[], index: number, used: Set<UiNode>): string {
  const texts: string[] = [], row = nodes[index]!;
  for (const node of nodes.slice(index + 1)) {
    if (!inside(node.bounds, row.bounds)) break;
    if (actionable(node) || has(node, "password")) continue;
    const text = ownText(node);
    if (text) { texts.push(text); used.add(node); }
  }
  return texts.join(", ");
}

/**
 * The title of the row that a switch or a checkbox with no name is in, or "". Android settings have such
 * rows: "Automatic time zone" and an unnamed switch. A wrong name is worse than none, so only the closest
 * clickable row counts, and only when it holds no other switch.
 */
function rowTitle(nodes: UiNode[], index: number, maxRow: number): string {
  const control = nodes[index]!;
  if (!has(control, "checkable")) return "";
  const start = nodes.findLastIndex((node, at) => at < index && actionable(node) && inside(control.bounds, node.bounds));
  const row = nodes[start];
  if (!row || area(row.bounds) > maxRow) return "";
  let title = "";
  for (const node of nodes.slice(start + 1)) {
    if (!inside(node.bounds, row.bounds)) break;
    if (node !== control && has(node, "checkable")) return "";
    if (!title && !actionable(node) && !has(node, "password")) title = ownText(node);
  }
  return title;
}
