import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const statementsOf = (tag: string) =>
  readFileSync(new URL(`../../drizzle/system/${tag}.sql`, import.meta.url), "utf8").split(
    "--> statement-breakpoint",
  );

it("knows each phone's ids from the reports it already has", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE device_connections
    (device_id text, capability text, origin_id text, last_seen_at integer)`);
  const insert = sqlite.prepare("INSERT INTO device_connections VALUES (?, ?, ?, ?)");
  for (const row of [
    ["old", "calendar", "phone", 10],
    ["old", "health", "phone", 10],
    ["new", "calendar", "phone", 20],
    ["other", "calendar", "tablet", 5],
    ["unknown", "calendar", null, 30],
  ])
    insert.run(row);
  for (const statement of statementsOf("0196_device_installs")) sqlite.exec(statement);

  expect(sqlite.prepare("SELECT * FROM device_installs ORDER BY device_id").all()).toEqual([
    { device_id: "new", install_id: "phone", former: 0 },
    { device_id: "old", install_id: "phone", former: 1 },
    { device_id: "other", install_id: "tablet", former: 0 },
  ]);
  const left = sqlite.prepare("SELECT device_id FROM device_connections ORDER BY 1").pluck().all();
  expect(left).toEqual(["new", "other", "unknown"]);
  sqlite.close();
});
