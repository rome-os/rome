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

it("numbers changes per window, including missed replies, and recovers with full", () => {
  const h = new TreeHistory(() => 0);
  const tree = frame(label, save, ...group).join("\n");
  const edited = tree.replace(label, edit);
  expect(h.read(1, tree)).toEqual({ type: "full", revision: 1, lines: tree.split("\n") });
  expect(h.read(1, tree)).toEqual({ type: "unchanged", revision: 1 });
  expect(h.read(1, edited)).toEqual({
    type: "diff",
    revision: 2,
    lines: ["window", contextRoot, "~ " + edit],
  });
  expect(h.read(2, tree)).toMatchObject({ type: "full", revision: 1 });
  expect(h.read(1, edited)).toEqual({ type: "unchanged", revision: 2 });
  expect(h.read(1, edited, "full")).toEqual({
    type: "full",
    revision: 2,
    lines: edited.split("\n"),
  });
  expect(h.read(1, tree, "full")).toMatchObject({ type: "full", revision: 3 });
  expect(h.read(1, tree)).toEqual({ type: "unchanged", revision: 3 });
  expect(h.read(2, tree)).toEqual({ type: "unchanged", revision: 1 });
});

it("bounds history by bytes and age and never reuses a lost baseline's number", () => {
  let now = 0;
  const h = new TreeHistory(() => now);
  const tree = frame(label).join("\n");
  h.read(1, tree);
  now += 15_000;
  expect(h.read(1, tree)).toMatchObject({ type: "full", revision: 2 });
  expect(h.read(1, label)).not.toHaveProperty("revision");
  expect(h.read(1, tree)).toMatchObject({ type: "full", revision: 3 });
  const big = tree.replace("Alice", "x".repeat(JSON_LIMIT / 2));
  expect(h.read(1, big)).toMatchObject({ revision: 4 });
  h.read(2, big);
  expect(h.read(1, big)).toMatchObject({ type: "full", revision: 5 });
  expect(new TreeHistory(() => now).read(1, big)).toMatchObject({ revision: 1 });
  h.read(3, "window\n" + root);
  expect(h.read(3, 'window\n1 AXWindow {"title":"x"}')).toMatchObject({
    type: "full",
    revision: 2,
  });
});
