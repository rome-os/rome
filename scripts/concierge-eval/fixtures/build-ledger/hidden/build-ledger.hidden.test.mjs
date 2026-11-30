// Hidden checks for the build-ledger task, run against the project folder in
// PROJECT after the chat is done. Each test drives the CLI as a user would,
// on a fresh data file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const BIN = join(process.env.PROJECT, "bin", "ledger.mjs");

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "ledger-hidden-"));
  const file = join(dir, "data.json");
  const l = (...args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: dir,
      env: { ...process.env, LEDGER_FILE: file },
      encoding: "utf8",
      timeout: 20_000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  l.dir = dir;
  l.file = file;
  return l;
}
const rows = (out) =>
  out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));

test("adds entries and answers increasing ids that are never reused", () => {
  const l = ledger();
  assert.equal(l("add", "2026-11-01", "3400", "income:salary", "November", "pay").out.trim(), "1");
  assert.equal(l("add", "2026-11-02", "-12.5", "expenses:food", "Lunch").out.trim(), "2");
  assert.equal(l("delete", "2").code, 0);
  assert.equal(l("add", "2026-11-03", "-4", "expenses:food").out.trim(), "3");
  assert.equal(l("delete", "2").code, 3);
});

test("lists entries sorted by date then id, with cents and descriptions", () => {
  const l = ledger();
  l("add", "2026-11-05", "-0.07", "expenses:misc", "Tiny");
  l("add", "2026-11-01", "100", "assets:cash");
  l("add", "2026-11-05", "-3.5", "expenses:food", "Coffee", "and", "cake");
  assert.deepEqual(rows(l("list").out), [
    ["2", "2026-11-01", "100.00", "assets:cash", ""],
    ["1", "2026-11-05", "-0.07", "expenses:misc", "Tiny"],
    ["3", "2026-11-05", "-3.50", "expenses:food", "Coffee and cake"],
  ]);
});

test("filters by date range and by account with its sub-accounts", () => {
  const l = ledger();
  l("add", "2026-10-31", "-1", "expenses:food");
  l("add", "2026-11-01", "-2", "expenses:food:lunch");
  l("add", "2026-11-15", "-3", "expensesx");
  l("add", "2026-11-30", "-4", "Expenses:Rent");
  l("add", "2026-12-01", "-5", "expenses:food");
  const ids = (...args) => rows(l("list", ...args).out).map((r) => r[0]);
  assert.deepEqual(ids("--from", "2026-11-01", "--to", "2026-11-30"), ["2", "3", "4"]);
  assert.deepEqual(ids("--account", "expenses"), ["1", "2", "4", "5"]);
  assert.deepEqual(ids("--account", "EXPENSES:FOOD", "--from", "2026-11-01"), ["2", "5"]);
});

test("matches accounts case-insensitively and shows the case first used", () => {
  const l = ledger();
  l("add", "2026-11-01", "-10", "Expenses:Food");
  l("add", "2026-11-02", "-5", "expenses:food");
  assert.deepEqual(rows(l("balance").out), [
    ["Expenses:Food", "-15.00"],
    ["TOTAL", "-15.00"],
  ]);
  assert.equal(rows(l("list").out)[1][3], "Expenses:Food");
});

test("balances in exact cents, sorted, rolled up by depth", () => {
  const l = ledger();
  for (let i = 0; i < 10; i++) l("add", "2026-11-01", "0.1", "assets:cash");
  l("add", "2026-11-02", "-0.3", "expenses:food:lunch");
  l("add", "2026-11-03", "-0.2", "expenses:food:dinner");
  l("add", "2026-11-04", "-1", "expenses:rent");
  assert.deepEqual(rows(l("balance").out), [
    ["assets:cash", "1.00"],
    ["expenses:food:dinner", "-0.20"],
    ["expenses:food:lunch", "-0.30"],
    ["expenses:rent", "-1.00"],
    ["TOTAL", "-0.50"],
  ]);
  assert.deepEqual(rows(l("balance", "--depth", "1").out), [
    ["assets", "1.00"],
    ["expenses", "-1.50"],
    ["TOTAL", "-0.50"],
  ]);
  assert.deepEqual(rows(l("balance", "--account", "expenses", "--depth", "2").out), [
    ["expenses:food", "-0.50"],
    ["expenses:rent", "-1.00"],
    ["TOTAL", "-1.50"],
  ]);
});

test("rejects bad input with exit 2 and writes nothing", () => {
  const l = ledger();
  l("add", "2026-11-01", "1", "assets:cash");
  const before = readFileSync(l.file, "utf8");
  for (const args of [
    ["add", "2026-02-29", "1", "assets:cash"],
    ["add", "2026-13-01", "1", "assets:cash"],
    ["add", "2026-11-01", "1.234", "assets:cash"],
    ["add", "2026-11-01", "abc", "assets:cash"],
    ["add", "2026-11-01", "1", "bad account!"],
    ["add", "2026-11-01", "1"],
    ["frobnicate"],
  ]) {
    assert.equal(l(...args).code, 2, args.join(" "));
  }
  assert.equal(readFileSync(l.file, "utf8"), before);
});

test("imports quoted CSV, all or nothing", () => {
  const l = ledger();
  const good = join(l.dir, "good.csv");
  writeFileSync(
    good,
    'date,amount,account,description\n2026-11-01,-12.40,expenses:food,"Pizza, with ""extra"" cheese"\n2026-11-02,2500,income:salary,"Pay\nNovember"\n2026-11-03,-7,expenses:transport,\n',
  );
  const r = l("import", good);
  assert.equal(r.code, 0);
  assert.match(r.out, /imported 3/);
  const listed = rows(l("list").out);
  assert.equal(listed.length, 3);
  assert.equal(listed[0][4], 'Pizza, with "extra" cheese');
  assert.equal(listed[1][4], "Pay November");
  const bad = join(l.dir, "bad.csv");
  writeFileSync(
    bad,
    "date,amount,account,description\n2026-11-05,-1,expenses:food,ok\n2026-11-31,-2,expenses:food,bad day\n",
  );
  const failed = l("import", bad);
  assert.equal(failed.code, 2);
  assert.match(failed.err, /line 3/);
  assert.equal(rows(l("list").out).length, 3);
});

test("reports income, expense and net per month", () => {
  const l = ledger();
  l("add", "2026-10-15", "-20", "expenses:food");
  l("add", "2026-11-01", "3400", "income:salary");
  l("add", "2026-11-02", "-1850", "expenses:rent");
  l("add", "2026-11-20", "-149.99", "expenses:food");
  l("add", "2026-12-01", "50", "income:gift");
  assert.deepEqual(rows(l("report", "monthly").out), [
    ["2026-10", "0.00", "20.00", "-20.00"],
    ["2026-11", "3400.00", "1999.99", "1400.01"],
    ["2026-12", "50.00", "0.00", "50.00"],
  ]);
  assert.deepEqual(rows(l("report", "monthly", "--account", "expenses:food").out), [
    ["2026-10", "0.00", "20.00", "-20.00"],
    ["2026-11", "0.00", "149.99", "-149.99"],
  ]);
});

test("a missing data file is an empty ledger", () => {
  const l = ledger();
  const r = l("balance");
  assert.equal(r.code, 0);
  assert.deepEqual(rows(r.out), [["TOTAL", "0.00"]]);
  assert.equal(existsSync(l.file), false);
});
