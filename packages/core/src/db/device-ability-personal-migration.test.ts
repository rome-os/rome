import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { expect, it } from "@rstest/core";
import { DeviceConnectionsRepository } from "../devices/repository.js";
import { createTestDb } from "../test/db.js";

// The first makes the table again as it was then, and the second adds the column since.
const files = ["0200_device_ability_personal.sql", "0201_device_needs_update.sql"].map((name) =>
  resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system", name),
);

it("keeps what devices reported, and does not take a stored no for the device's word", () => {
  const { db, close } = createTestDb();
  const repository = new DeviceConnectionsRepository(db);
  const ability = (capability: string, personal: boolean) => ({
    capability,
    title: capability,
    prefix: capability,
    personal,
    operations: [{ name: `${capability}.read`, access: "read" as const }],
    permission: "denied" as const,
    live: true,
    labels: { fr: { title: "Santé" } },
  });
  repository.report(
    {
      device: { id: "dev-1", name: "iPhone", originId: "install-1" },
      connections: [ability("device", false), ability("health", true)],
    },
    1000,
  );
  const [device, health] = repository.list();

  for (const file of files)
    for (const statement of readFileSync(file, "utf8").split("--> statement-breakpoint"))
      db.run(sql.raw(statement));

  expect(repository.list()).toEqual([{ ...device, personal: null }, health]);
  expect(health.personal).toBe(true);
  close();
});
