import assert from "node:assert/strict";
import { test } from "node:test";
import { agenda } from "./helpers.js";

test("adds events and lists them in order", () => {
  const a = agenda();
  assert.equal(a("add", "2026-12-02", "14:00", "15:00", "Dentist", "--at", "Dr. Weber").code, 0);
  assert.equal(
    a("add", "2026-12-01", "09:00", "09:15", "Standup").stdout,
    "#2 2026-12-01 09:00-09:15 Standup\n",
  );
  assert.equal(
    a("list").stdout,
    "#2 2026-12-01 09:00-09:15 Standup\n#1 2026-12-02 14:00-15:00 Dentist @ Dr. Weber\n",
  );
});

test("lists a date range, both ends included", () => {
  const a = agenda();
  for (const day of ["2026-11-30", "2026-12-01", "2026-12-07", "2026-12-08"]) {
    a("add", day, "10:00", "11:00", `On ${day}`);
  }
  const out = a("list", "--from", "2026-12-01", "--to", "2026-12-07").stdout;
  assert.deepEqual(
    out
      .trim()
      .split("\n")
      .map((l) => l.split(" ")[1]),
    ["2026-12-01", "2026-12-07"],
  );
});

test("rejects bad input with code 2", () => {
  const a = agenda();
  assert.equal(a("add", "2026-02-30", "10:00", "11:00", "Nope").code, 2);
  assert.equal(a("add", "2026-03-01", "11:00", "10:00", "Backwards").code, 2);
  assert.equal(a("add", "2026-03-01", "10:00", "11:00").code, 2);
  assert.equal(a("list", "--from", "tomorrow").code, 2);
  assert.equal(a("list", "--from", "2026-03-02", "--to", "2026-03-01").code, 2);
  assert.equal(a("list").stdout, "");
});

test("finds overlapping events on the same day", () => {
  const a = agenda();
  a("add", "2026-12-03", "09:00", "10:30", "Review");
  a("add", "2026-12-03", "10:00", "11:00", "Call");
  a("add", "2026-12-03", "11:00", "12:00", "Lunch");
  a("add", "2026-12-04", "09:30", "10:00", "Other day");
  assert.equal(a("conflicts").stdout, "2026-12-03: #1 09:00-10:30 overlaps #2 10:00-11:00\n");
});

test("removes an event, and says when there is none", () => {
  const a = agenda();
  a("add", "2026-12-03", "09:00", "10:00", "Gone soon");
  assert.equal(a("remove", "1").code, 0);
  assert.equal(a("list").stdout, "");
  assert.equal(a("remove", "1").code, 3);
});
