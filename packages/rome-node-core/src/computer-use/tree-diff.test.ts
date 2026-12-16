import { expect, it } from "@rstest/core";
import { changes, TreeHistory } from "./tree-diff.js";
import { JSON_LIMIT } from "./protocol.js";

const root = "1 AXWindow {}";
const contextRoot = "  " + root;
const label = '  2 AXTextField {"value":"Alice"}';
const edit = '  2 AXTextField {"value":"Bob"}';
const save = '  3 AXButton {"title":"Save","actions":[]}';
const enabled = '  3 AXButton {"title":"Save","actions":["AXPress"]}';
const group = [
  '  4 AXGroup {"title":"Attachment"}',
  '    5 AXButton {"title":"Save"}',
  '    6 AXButton {"title":"Cancel"}',
];
const frame = (...rows: string[]) => [
  "window",
  root,
  ...rows,
  "menuBar",
  "7 AXMenuBar {}",
  "popups",
];

it("shows current lines in tree order and groups removals by surface", () => {
  const before = [...frame(label, save), "8 AXMenu {}"];
  const after = frame(edit, enabled, ...group);
  expect(changes(before, after)).toEqual([
    "window",
    contextRoot,
    "~ " + edit,
    "~ " + enabled,
    ...group.map((line) => "+ " + line),
    "popups",
    "Removed element IDs: 8",
  ]);
  expect(changes(after, frame(edit, enabled))).toEqual(["window", "Removed element IDs: 4-6"]);
  const child = '    5 AXButton {"title":"Copy"}';
  expect(changes(after, frame(edit, enabled, group[0], child, group[2]))).toEqual([
    "window",
    contextRoot,
    "  " + group[0],
    "~ " + child,
  ]);
});

it("aligns the next sibling with the inserted group and omits it after an append", () => {
  const before = frame(label, save);
  const added = ["window", contextRoot, ...group.map((line) => "+ " + line)];
  expect(changes(before, frame(...group, label, save))).toEqual([...added, "  " + label]);
  expect(changes(before, frame(label, ...group, save))).toEqual([...added, "  " + save]);
  expect(changes(before, frame(label, save, ...group))).toEqual(added);
});

it("falls back on ambiguous edits, moves, reordering and changed roots", () => {
  const copy = save.replace("3 ", "9 ");
  const lines = frame(label, save, copy);
  expect(changes(lines, frame(edit, save, copy))).toEqual(["window", contextRoot, "~ " + edit]);
  expect(changes(lines, frame(label, enabled, copy))).toBeUndefined();
  for (const rows of [
    frame(save, label),
    frame(label, "  " + save),
    [...frame(label), save.trim()],
    frame(label, save.replace("AXButton", "AXGroup")),
    frame(label, save).map((line) => line.replace("1 AXWindow", "9 AXWindow")),
  ])
    expect(changes(frame(label, save), rows)).toBeUndefined();
});

it("bounds revisions by window, bytes, age and what the caller received", () => {
  let now = 0;
  const history = new TreeHistory(() => now);
  const tree = frame(label, save, ...group).join("\n");
  const read = (token = "", value = tree, id = 1) =>
    history.read(id, value, { [id]: token }) as { type: string; revision: string };
  const initial = read();
  expect(initial.type).toBe("full");
  const same = read(initial.revision);
  expect(same).toMatchObject({ type: "unchanged", baseRevision: initial.revision });
  const diff = read(same.revision, tree.replace(label, edit));
  expect(diff).toMatchObject({
    type: "diff",
    baseRevision: same.revision,
    lines: ["window", contextRoot, "~ " + edit],
  });
  expect(read(diff.revision, tree, 2).type).toBe("full");
  const reset = read(same.revision);
  expect(reset.type).toBe("full");
  now += 15_000;
  expect(read(reset.revision).type).toBe("full");
  const small = frame(label).join("\n");
  expect(read(read("", small).revision, small.replace("Alice", "x".repeat(16000))).type).toBe(
    "full",
  );
  const big = tree.replace("Alice", "x".repeat(JSON_LIMIT / 2));
  const old = read("", big);
  read("", big, 2);
  expect(read(old.revision, big).type).toBe("full");
});
