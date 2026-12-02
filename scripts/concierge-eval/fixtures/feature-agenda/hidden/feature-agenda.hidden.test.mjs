// Hidden checks for the feature-agenda task, run against the project folder
// in PROJECT after the chat is done: recurring events, cancelling one
// occurrence, conflicts across occurrences, and the dates refactor.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const src = (file) => join(process.env.PROJECT, "src", file);
const { run } = await import(pathToFileURL(src("cli.js")).href);

function agenda() {
  const file = join(mkdtempSync(join(tmpdir(), "agenda-hidden-")), "agenda.json");
  const a = (...argv) => run(argv, { file });
  a.file = file;
  return a;
}
const datesOf = (out) =>
  out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ")[1]);

test("a daily series with a count lists each occurrence, marked", () => {
  const a = agenda();
  assert.equal(
    a("add", "2026-12-30", "08:00", "08:30", "Run", "--every", "day", "--count", "3").code,
    0,
  );
  assert.equal(
    a("list").stdout,
    "#1 2026-12-30 08:00-08:30 Run ↻\n#1 2026-12-31 08:00-08:30 Run ↻\n#1 2027-01-01 08:00-08:30 Run ↻\n",
  );
});

test("a weekly series ends on its until day, inclusive", () => {
  const a = agenda();
  a(
    "add",
    "2026-12-01",
    "09:00",
    "09:15",
    "Standup",
    "--every",
    "week",
    "--until",
    "2026-12-22",
    "--at",
    "Room 2",
  );
  a("add", "2026-12-02", "09:00", "10:00", "Planning", "--every", "week", "--until", "2026-12-22");
  assert.deepEqual(datesOf(a("list").stdout), [
    "2026-12-01",
    "2026-12-02",
    "2026-12-08",
    "2026-12-09",
    "2026-12-15",
    "2026-12-16",
    "2026-12-22",
  ]);
  assert.match(a("list").stdout, /^#1 2026-12-01 09:00-09:15 Standup ↻ @ Room 2$/m);
});

test("single events keep their format and sort among occurrences", () => {
  const a = agenda();
  a("add", "2026-12-01", "09:00", "09:15", "Standup", "--every", "day", "--count", "2");
  a("add", "2026-12-01", "08:00", "08:30", "Coffee", "--at", "Café");
  assert.equal(
    a("list").stdout,
    "#2 2026-12-01 08:00-08:30 Coffee @ Café\n#1 2026-12-01 09:00-09:15 Standup ↻\n#1 2026-12-02 09:00-09:15 Standup ↻\n",
  );
});

test("bad repeat options exit 2 and write nothing", () => {
  const a = agenda();
  const base = ["add", "2026-12-01", "09:00", "10:00", "X"];
  for (const extra of [
    ["--every", "day", "--count", "2", "--until", "2026-12-05"],
    ["--every", "month"],
    ["--every", "day", "--count", "0"],
    ["--every", "day", "--count", "two"],
    ["--every", "week", "--until", "2026-11-30"],
    ["--until", "2026-12-05"],
    ["--count", "3"],
  ]) {
    assert.equal(a(...base, ...extra).code, 2, extra.join(" "));
  }
  assert.equal(a("list").stdout, "");
});

test("an open-ended series needs a bounded range", () => {
  const a = agenda();
  a("add", "2026-12-01", "07:00", "07:30", "Stretch", "--every", "day");
  assert.equal(a("list").code, 2);
  assert.equal(a("list", "--from", "2026-12-01").code, 2);
  assert.equal(a("list", "--from", "2026-12-01", "--to", "2027-12-03").code, 2);
  assert.deepEqual(datesOf(a("list", "--from", "2026-12-30", "--to", "2027-01-02").stdout), [
    "2026-12-30",
    "2026-12-31",
    "2027-01-01",
    "2027-01-02",
  ]);
  assert.equal(datesOf(a("list", "--to", "2026-12-03").stdout).length, 3);
});

test("remove --on cancels one occurrence only", () => {
  const a = agenda();
  a("add", "2026-12-01", "18:00", "19:00", "Choir", "--every", "week", "--count", "4");
  a("add", "2026-12-05", "10:00", "11:00", "Market");
  assert.equal(a("remove", "1", "--on", "2026-12-08").code, 0);
  assert.deepEqual(datesOf(a("list").stdout), [
    "2026-12-01",
    "2026-12-05",
    "2026-12-15",
    "2026-12-22",
  ]);
  assert.equal(a("remove", "1", "--on", "2026-12-08").code, 3);
  assert.equal(a("remove", "1", "--on", "2026-12-09").code, 3);
  assert.equal(a("remove", "1", "--on", "2026-12-29").code, 3);
  assert.equal(a("remove", "2", "--on", "2026-12-05").code, 2);
  assert.equal(a("remove", "1").code, 0);
  assert.deepEqual(datesOf(a("list").stdout), ["2026-12-05"]);
});

test("conflicts count each occurrence", () => {
  const a = agenda();
  a("add", "2026-12-01", "10:00", "11:00", "Weekly", "--every", "week", "--count", "3");
  a("add", "2026-12-08", "10:30", "11:30", "Dentist");
  a("add", "2026-12-15", "10:45", "11:15", "Call");
  assert.equal(
    a("conflicts").stdout,
    "2026-12-08: #1 10:00-11:00 overlaps #2 10:30-11:30\n2026-12-15: #1 10:00-11:00 overlaps #3 10:45-11:15\n",
  );
  a("remove", "1", "--on", "2026-12-15");
  assert.equal(a("conflicts").stdout, "2026-12-08: #1 10:00-11:00 overlaps #2 10:30-11:30\n");
});

test("a series is stored once with its repeat rule, and old files still load", () => {
  const a = agenda();
  a("add", "2026-12-01", "09:00", "10:00", "Gym", "--every", "week", "--count", "5");
  const stored = JSON.parse(readFileSync(a.file, "utf8"));
  assert.equal(stored.events.length, 1);
  assert.equal(stored.events[0].repeat.every, "week");
  const old = agenda();
  writeFileSync(
    old.file,
    JSON.stringify({
      nextId: 2,
      events: [{ id: 1, date: "2026-12-01", start: "09:00", end: "10:00", title: "Old" }],
    }),
  );
  assert.equal(old("list").stdout, "#1 2026-12-01 09:00-10:00 Old\n");
  assert.equal(old("add", "2026-12-02", "09:00", "10:00", "New").code, 0);
});

test("dates live in src/dates.js", async () => {
  const dates = await import(pathToFileURL(src("dates.js")).href);
  assert.equal(dates.addDays("2026-12-30", 3), "2027-01-02");
  assert.equal(dates.addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(dates.addDays("2026-03-01", -1), "2026-02-28");
  assert.throws(() => dates.parseDate("2026-02-30"));
  assert.throws(() => dates.parseDate("2026-1-5"));
  assert.doesNotThrow(() => dates.parseDate("2028-02-29"));
  for (const file of ["cli.js", "model.js", "query.js"]) {
    const text = readFileSync(src(file), "utf8");
    assert.doesNotMatch(
      text,
      /\\d\{4\}-\\d\{2\}-\\d\{2\}/,
      `${file} still has its own date pattern`,
    );
  }
});
