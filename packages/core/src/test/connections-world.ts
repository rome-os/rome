// Rome's connections over one database, with a stand-in for each platform
// (account-cases.ts): the ledger, the registry and the setups run for real. No
// chat app's client starts, so nothing listens for messages.

import type { KindEntry } from "@rome/api-types/connection-kinds";
import { Hono } from "hono";
import type { ApiDeps } from "../api/deps.js";
import { type ConnectionView, connectionsRoutes } from "../api/routes/connections.js";
import { heldConnections } from "../connections/held-connections.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { SetupManager } from "../connections/setup/manager.js";
import type { SetupState } from "../connections/setup/types.js";
import { githubShellUse } from "../connections/github/shell-copies.js";
import { connectionsBlock, registryServices } from "../core/connections-header.js";
import type { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import type { DrizzleDb } from "../db/index.js";
import { ACCOUNT_CASES, type AccountCase, type Platform, type Who } from "./account-cases.js";

/** Rome over `db`, before it loads its connections. */
export function connectionsWorld(db: DrizzleDb, cases: readonly AccountCase[] = ACCOUNT_CASES) {
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  const platforms = new Map<string, Platform>();
  for (const each of cases) {
    const platform: Platform = { who: "first", refuses: false, takenBack: [] };
    platforms.set(each.kind, platform);
    registry.register(each.descriptor(platform, registry), { messaging: each.messaging });
  }
  const setups = new SetupManager({ registry });
  const held = heldConnections(registry);
  const app = new Hono().route(
    "/",
    connectionsRoutes({ db, connectionRegistry: registry } as ApiDeps),
  );

  return {
    registry,
    setups,
    held,
    app,
    platform: (kind: string) => platforms.get(kind)!,

    /** The person signs in as `who`: to fix the connection `fixing`, else to add an
     *  account. Answers how the setup ended. */
    async signIn(each: AccountCase, who: Who, fixing?: string): Promise<SetupState> {
      const { kind, fills } = each;
      platforms.get(kind)!.who = who;
      const target = { connectionKind: kind, ...(fixing ? { connectionId: fixing } : {}) };
      const { cid } = await setups.start(target, registry.getDescriptor(kind)!.grant);
      while (true) {
        const state = setups.state(cid);
        if (!state) throw new Error(`the setup of ${kind} is gone`);
        if (state.status === "awaiting-input") {
          if (state.error) throw new Error(state.error);
          const asked = state.form.fields.map(({ name }) => [name, fills?.[who][name] ?? ""]);
          await setups.provideInput(cid, Object.fromEntries(asked));
        } else if (state.status === "awaiting-redirect") {
          await setups.provideReturn(cid, { handoff: "handoff", state: "state" });
        } else if (state.status === "presenting") {
          await new Promise((resolve) => setTimeout(resolve, 1));
        } else return state;
      }
    },

    /** What `GET /connections` answers. */
    async list(): Promise<{ kinds: KindEntry[]; connections: ConnectionView[] }> {
      return (await app.request("/connections")).json();
    },

    /** The lines of the agents' `<connections>` header for the accounts Rome holds. */
    async header(channels?: ChannelRecordsRepository): Promise<string[]> {
      const services = await registryServices(
        registry,
        (id) => held.all().find(({ connectionId }) => connectionId === id),
        (id) => channels?.byConnection(id) ?? null,
        githubShellUse(registry.all()),
      );
      return connectionsBlock(services)
        .split("\n")
        .filter((line) => line.startsWith("- "));
    },
  };
}
