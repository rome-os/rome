import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type {
  ComposioAccountsSource,
  ComposioServiceSource,
} from "@rome/api-types/connection-kind-entries";
import { createComposioServices } from "./composio-services.js";

const service = (
  toolkit: string,
  name: string,
  change: Partial<ComposioServiceSource> = {},
): ComposioServiceSource => ({
  toolkit,
  name,
  glyph: toolkit,
  offered: true,
  usedThroughComposio: true,
  ...change,
});

const SERVICES = [
  service("linear", "Linear"),
  service("stripe", "Stripe"),
  service("hubspot", "HubSpot"),
  // Rome connects it itself, whatever account Composio still holds.
  service("notion", "Notion", { usedThroughComposio: false }),
];

function setup() {
  /** What Composio says; null while it does not answer. */
  const answer: { now: ComposioAccountsSource | null } = {
    now: {
      ready: true,
      accounts: [
        { toolkit: "linear", status: "EXPIRED" },
        { toolkit: "linear", status: "ACTIVE" },
        { toolkit: "stripe", status: "EXPIRED" },
        { toolkit: "notion", status: "ACTIVE" },
      ],
    },
  };
  const app = { on: true };
  let reads = 0;
  const services = createComposioServices({
    services: SERVICES,
    accounts: async () => {
      reads++;
      if (!answer.now) throw new Error("Composio is down");
      return answer.now;
    },
    usable: () => app.on,
  });
  return { answer, app, services, reads: () => reads };
}
const states = (list: { service: string; state: string | null }[] | null) =>
  list?.map((s) => [s.service, s.state]);

describe("the services Composio connects", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("lists each one used through Composio with its state, and where to connect it", async () => {
    const list = await setup().services.list();
    expect(states(list)).toEqual([
      ["linear", "working"],
      ["stripe", "broken"],
      ["hubspot", null],
    ]);
    expect(list.map((s) => s.connect)).toEqual([
      null,
      expect.objectContaining({ body: { provider: "stripe" } }),
      expect.objectContaining({
        method: "POST",
        path: "/api/apps/connector/connectors",
        body: { provider: "hubspot" },
      }),
    ]);
  });

  it("lists them as not connected while Composio does not answer or is not set up", async () => {
    const { answer, services } = setup();
    const none = SERVICES.slice(0, 3).map((s) => [s.toolkit, null]);
    answer.now = { ready: false, reason: "not_configured" };
    expect(states(await services.list())).toEqual(none);
    answer.now = null;
    expect(states(await services.list())).toEqual(none);
  });

  it("lists none while the Connector app is off, since nothing can connect or call them", async () => {
    const { app, services } = setup();
    await services.list();
    app.on = false;
    expect(await services.list()).toEqual([]);
    expect(services.connected()).toEqual([]);
    app.on = true;
    expect(services.connected()).toHaveLength(2);
  });

  it("keeps the connected ones without waiting, reads again when stale, and keeps the last list through a failure", async () => {
    rs.useFakeTimers({ toFake: ["Date"] });
    const { answer, services, reads } = setup();
    const connected = [
      ["linear", "working"],
      ["stripe", "broken"],
    ];
    // Nothing is known before a read ends; the first call starts one.
    expect(services.connected()).toBeNull();
    expect(services.connected()).toBeNull();
    await rs.waitFor(() => expect(states(services.connected())).toEqual(connected));
    expect(reads()).toBe(1);

    answer.now = null;
    rs.setSystemTime(Date.now() + 10 * 60_000);
    expect(states(services.connected())).toEqual(connected);
    await rs.waitFor(() => expect(reads()).toBeGreaterThan(1));
    expect(states(services.connected())).toEqual(connected);
  });
});
