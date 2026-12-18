import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { followedAdapters } from "../registry.js";
import type { WatchEnv } from "../types.js";
import { composioServices, listWatchSources as listWith, NO_RELAY_REASON } from "./status.js";

describe("composioServices", () => {
  it("lists the Composio services from the catalog, without the ones Rome manages", () => {
    const services = composioServices(
      [
        { toolkit: "googlecalendar", status: "ACTIVE" },
        { toolkit: "notion", status: "EXPIRED" },
      ],
      true,
    );
    const ids = services.map((s) => s.service);
    expect(ids).toContain("googlecalendar");
    expect(ids).not.toContain("github");
    expect(ids).not.toContain("slack");
    expect(ids).not.toContain("gmail");
    const byId = new Map(services.map((s) => [s.service, s]));
    expect(byId.get("googlecalendar")).toMatchObject({ state: "working", connect: null });
    expect(byId.get("notion")?.state).toBe("broken");
    expect(byId.get("linear")).toMatchObject({
      state: null,
      connect: {
        kind: "composio",
        path: "/api/apps/connector/connectors",
        body: { provider: "linear" },
        needsLogin: false,
      },
    });
  });

  it("asks for the Composio sign-in first when Rome is not signed in", () => {
    const [first] = composioServices([], false);
    expect(first?.connect).toMatchObject({
      needsLogin: true,
      login: { method: "POST", path: "/api/apps/connector/login/start" },
    });
  });
});

describe("listWatchSources", () => {
  const env: WatchEnv = {
    app: {} as AppActionRuntimeDeps,
    relayDepositUrl: async () => "https://relay.example/h/mbox",
    relayEndpointUrl: async () => null,
    composio: {
      signedIn: async () => true,
      accounts: async () => [{ toolkit: "linear", status: "ACTIVE" }],
      ensureTriggers: async () => ({ ok: true, subscription: "active" }),
    },
  };
  const adapters = followedAdapters().map((adapter) => ({
    ...adapter,
    connected: async () => true,
    account: async () => adapter.source + "@example.com",
  }));
  it("lists connected Composio services but offers only mail for Following", async () => {
    const { services, watch } = await listWith(adapters, env);
    expect(services.find((s) => s.service === "linear")?.state).toBe("working");
    expect(watch.map((w) => [w.service, w.status, w.account])).toEqual([
      ["google", "ready", "google@example.com"],
      ["microsoft", "ready", "microsoft@example.com"],
    ]);
    expect(watch[0]?.kinds[0]?.triggers[0]?.eventName).toBe(
      "provider:event:google.gmail_new_message",
    );
    expect(watch[0]?.replaces).toEqual(["gmail"]);
  });
  it("reports connection, relay and account failures independently", async () => {
    const { watch } = await listWith(
      [
        { ...adapters[0], connected: async () => false },
        {
          ...adapters[1],
          account: async () => {
            throw Error("cannot read");
          },
        },
      ],
      env,
    );
    expect(watch.map((w) => w.status)).toEqual(["not_connected", "error"]);
    const missing = await listWith(adapters, { ...env, relayDepositUrl: async () => null });
    expect(missing.watch[0]).toMatchObject({ status: "no_relay", statusReason: NO_RELAY_REASON });
  });
  it("starts both mail account reads before either returns, keeping their order", async () => {
    const started: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = listWith(
      adapters.map((a) => ({
        ...a,
        account: async () => {
          started.push(a.source);
          await ready;
          return a.source;
        },
      })),
      env,
    );
    await rs.waitFor(() => expect(started).toHaveLength(2));
    release();
    expect((await result).watch.map((w) => w.service)).toEqual(["google", "microsoft"]);
  });
});
