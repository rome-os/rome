import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { connectServiceTools } from "../core/connect-service-tool.js";
import type { Device, Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { startRomeNode, type TestRomeNode } from "../test/rome-node.js";
import { deviceKinds } from "./connect-card.js";
import { describedDevices, type DescribedDevices } from "./described-devices.js";

const fail = (error: unknown) => {
  throw error;
};

/** `connect_service`'s description of the kinds, as a turn builds it. */
async function descriptionOf(described: DescribedDevices): Promise<string> {
  const describedKinds = deviceKinds(await described.current());
  const [tool] = connectServiceTools({ widgets: "card", hasSpeaker: true, describedKinds });
  return JSON.stringify(tool!.inputSchema);
}

describe("the devices connect_service describes, over Devices", () => {
  let node: TestRomeNode;
  let testDb: TestDb;
  let devices: Devices;

  beforeEach(async () => {
    node = await startRomeNode();
    testDb = createTestDb();
    devices = createDevices({
      db: testDb.db,
      turnOffSyncedData: () => {},
      createClient: node.createClient,
    });
  });
  afterEach(async () => {
    await node.close();
    testDb.close();
  });

  it("names an ability that is off, one a later report adds, and none of a removed device", async () => {
    const phone = node.signIn({ name: "iPhone" });
    const report = (...titles: string[]) =>
      Effect.runSync(
        devices.receiveReport({
          device: phone.id,
          abilities: titles.map((title) => ({
            id: title.toLowerCase(),
            title,
            on: false,
            tools: [],
          })),
        }),
      );
    report("Calendar");
    const described = describedDevices(devices, fail);
    expect(await descriptionOf(described)).toContain("is Calendar");

    report("Calendar", "Reminders");
    described.readAgain();
    await expect.poll(() => descriptionOf(described)).toContain("is Reminders");

    await Effect.runPromise(devices.remove(phone.id));
    described.readAgain();
    await expect.poll(() => descriptionOf(described)).not.toContain("is Calendar");
  });
});

describe("when the devices are read", () => {
  /** A list whose reads the test answers one by one. */
  function slowList() {
    const reads: ((devices: Device[] | Error) => void)[] = [];
    const list = () =>
      Effect.promise(
        () =>
          new Promise<Device[]>((resolve, reject) =>
            reads.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer))),
          ),
      );
    return { list, reads };
  }
  const phone = (id: string): Device[] => [{ id, name: id, abilities: [] }];

  it("waits only for the first list, and then reads none for a turn", async () => {
    const { list, reads } = slowList();
    const described = describedDevices({ list }, fail);
    const first = described.current();
    expect(described.nameOf("first")).toBeUndefined();
    reads[0]!(phone("first"));
    expect(await first).toEqual(phone("first"));
    expect(described.nameOf("first")).toBe("first");
    await described.current();
    expect(reads).toHaveLength(1);

    // A read under way holds no turn up.
    described.readAgain();
    expect(await described.current()).toEqual(phone("first"));
    reads[1]!(phone("second"));
    await expect.poll(() => described.current()).toEqual(phone("second"));
  });

  it("reads again behind a turn that finds the last read five minutes old", async () => {
    const { list, reads } = slowList();
    const now = rs.spyOn(Date, "now");
    try {
      const start = Date.now();
      now.mockReturnValue(start);
      const described = describedDevices({ list }, fail);
      reads[0]!(phone("first"));
      await described.current();
      now.mockReturnValue(start + 5 * 60_000 + 1);
      expect(await described.current()).toEqual(phone("first"));
      await described.current();
      expect(reads).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps the later read when an earlier one ends after it", async () => {
    const { list, reads } = slowList();
    const described = describedDevices({ list }, fail);
    described.readAgain();
    reads[1]!(phone("later"));
    await expect.poll(() => described.current()).toEqual(phone("later"));
    reads[0]!(phone("earlier"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await described.current()).toEqual(phone("later"));
  });

  it("reads again on the next turn after the first read broke", async () => {
    const { list, reads } = slowList();
    const errors: unknown[] = [];
    const described = describedDevices({ list }, (error) => errors.push(error));
    const first = described.current();
    reads[0]!(new Error("broken"));
    expect(await first).toEqual([]);
    expect(errors).toHaveLength(1);
    reads[1]!(phone("second"));
    expect(await described.current()).toEqual(phone("second"));
  });
});
