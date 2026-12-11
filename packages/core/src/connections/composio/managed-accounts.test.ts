import { describe, expect, it } from "@rstest/core";
import {
  AliasConflictError,
  type ConnectAccountRow,
  type ConnectPort,
  disconnectManagedToolkit,
  isAliasConflict,
  reconcileManagedConnection,
  ROME_MANAGED_ALIAS,
  selectProvisionableAuthScheme,
  selectReusableAuthConfig,
  toManagedAccounts,
} from "./managed-accounts.js";

const row = (id: string, toolkit: string, status: string, alias: string | null = null) => ({
  id,
  toolkit: { slug: toolkit },
  status,
  alias,
});

describe("toManagedAccounts", () => {
  it("leaves out a sign-in the guardian abandoned or refused", () => {
    const rows = ["INITIATED", "INITIALIZING", "FAILED"].map((status, i) =>
      row(`ca_${i}`, "notion", status, ROME_MANAGED_ALIAS),
    );
    expect(toManagedAccounts(rows)).toEqual([]);
  });

  it("keeps a working account and one that stopped working", () => {
    expect(
      toManagedAccounts([
        row("ca_1", "notion", "ACTIVE", ROME_MANAGED_ALIAS),
        row("ca_2", "linear", "EXPIRED", ROME_MANAGED_ALIAS),
      ]),
    ).toEqual([
      { id: "ca_1", toolkit: "notion", status: "ACTIVE" },
      { id: "ca_2", toolkit: "linear", status: "EXPIRED" },
    ]);
  });

  it("leaves out accounts the guardian connected outside Rome", () => {
    expect(
      toManagedAccounts([row("ca_1", "notion", "ACTIVE"), row("ca_2", "notion", "ACTIVE", "work")]),
    ).toEqual([]);
  });
});

describe("auth config selection", () => {
  it("prefers Composio's own config, then an API key one, then any the guardian made", () => {
    const managed = {
      id: "ac_m",
      status: "ENABLED",
      toolkit: { slug: "neon" },
      is_composio_managed: true,
    };
    const key = {
      id: "ac_k",
      status: "ENABLED",
      toolkit: { slug: "neon" },
      auth_scheme: "API_KEY",
    };
    const own = { id: "ac_o", status: "ENABLED", toolkit: { slug: "neon" }, auth_scheme: "OAUTH2" };
    expect(selectReusableAuthConfig([own, key, managed], "NEON")).toBe("ac_m");
    expect(selectReusableAuthConfig([own, key], "neon")).toBe("ac_k");
    expect(selectReusableAuthConfig([own], "neon")).toBe("ac_o");
  });

  it("ignores disabled configs and other services'", () => {
    expect(
      selectReusableAuthConfig(
        [
          { id: "ac_1", status: "DISABLED", toolkit: { slug: "neon" }, auth_scheme: "API_KEY" },
          {
            id: "ac_2",
            status: "ENABLED",
            toolkit: { slug: "supabase" },
            is_composio_managed: true,
          },
        ],
        "neon",
      ),
    ).toBeNull();
  });

  it("sets up an API key over DCR, DCR alone, and nothing for the guardian's own OAuth", () => {
    expect(selectProvisionableAuthScheme([{ mode: "dcr_oauth" }, { mode: "API_KEY" }])).toBe(
      "API_KEY",
    );
    expect(selectProvisionableAuthScheme([{ mode: "DCR_OAUTH" }])).toBe("DCR_OAUTH");
    expect(selectProvisionableAuthScheme([{ mode: "OAUTH2" }])).toBeNull();
    expect(selectProvisionableAuthScheme(undefined)).toBeNull();
  });
});

/** Composio's accounts in memory. A link makes an `INITIALIZING` account, as Composio does. */
function fakePort(initial: ConnectAccountRow[] = []) {
  const rows = [...initial];
  const calls = { deleted: [] as string[], links: 0 };
  let link: ConnectPort["createLink"] = async () => {
    rows.push({ id: `ca_new_${rows.length}`, alias: ROME_MANAGED_ALIAS, status: "INITIALIZING" });
    return { redirectUrl: "https://auth.example/redirect" };
  };
  const port: ConnectPort = {
    listByToolkit: async () => rows.map((r) => ({ ...r })),
    deleteAccount: async (id) => {
      calls.deleted.push(id);
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    },
    createLink: async (input) => {
      calls.links++;
      return link(input);
    },
  };
  return { port, rows, calls, setLink: (f: ConnectPort["createLink"]) => (link = f) };
}

const PARAMS = {
  userId: "rome-guardian",
  toolkit: "notion",
  authConfigId: "ac_1",
  callbackUrl: "https://rome.example/api/connections/composio/return",
};

describe("reconcileManagedConnection", () => {
  it("keeps a working account and makes no link", async () => {
    const { port, calls } = fakePort([{ id: "ca_1", alias: ROME_MANAGED_ALIAS, status: "ACTIVE" }]);
    expect(await reconcileManagedConnection(port, PARAMS)).toEqual({
      kind: "existing",
      id: "ca_1",
    });
    expect(calls).toEqual({ deleted: [], links: 0 });
  });

  it("links a service with no account", async () => {
    const { port, calls } = fakePort();
    expect(await reconcileManagedConnection(port, PARAMS)).toEqual({
      kind: "redirect",
      url: "https://auth.example/redirect",
    });
    expect(calls.links).toBe(1);
  });

  it("deletes an abandoned sign-in or a broken account before linking again", async () => {
    for (const status of ["INITIALIZING", "EXPIRED"]) {
      const { port, calls } = fakePort([{ id: "ca_old", alias: ROME_MANAGED_ALIAS, status }]);
      expect((await reconcileManagedConnection(port, PARAMS)).kind).toBe("redirect");
      expect(calls.deleted).toEqual(["ca_old"]);
    }
  });

  it("leaves an account the guardian connected outside Rome alone", async () => {
    const { port, calls } = fakePort([{ id: "ca_own", alias: "work", status: "ACTIVE" }]);
    expect((await reconcileManagedConnection(port, PARAMS)).kind).toBe("redirect");
    expect(calls.deleted).toEqual([]);
  });

  it("takes the account a connect beside it made when it loses the alias", async () => {
    const { port, rows, calls, setLink } = fakePort();
    setLink(async () => {
      rows.push({ id: "ca_winner", alias: ROME_MANAGED_ALIAS, status: "ACTIVE" });
      throw new AliasConflictError();
    });
    expect(await reconcileManagedConnection(port, PARAMS)).toEqual({
      kind: "existing",
      id: "ca_winner",
    });
    expect(calls.links).toBe(1);
  });

  it("gives up after three tries while the alias stays taken", async () => {
    const { port, calls, setLink } = fakePort();
    setLink(async () => {
      throw new AliasConflictError();
    });
    await expect(reconcileManagedConnection(port, PARAMS)).rejects.toThrow(/contention/);
    expect(calls.links).toBe(3);
  });
});

describe("disconnectManagedToolkit", () => {
  const params = { userId: "rome-guardian", toolkit: "notion" };

  it("deletes Rome's account, a broken one too", async () => {
    const { port, calls } = fakePort([
      { id: "ca_1", alias: ROME_MANAGED_ALIAS, status: "ACTIVE" },
      { id: "ca_2", alias: ROME_MANAGED_ALIAS, status: "EXPIRED" },
    ]);
    expect(await disconnectManagedToolkit(port, params)).toEqual({ deleted: 2 });
    expect(calls.deleted).toEqual(["ca_1", "ca_2"]);
  });

  it("leaves an account the guardian connected outside Rome alone", async () => {
    const { port, calls } = fakePort([{ id: "ca_own", alias: "work", status: "ACTIVE" }]);
    expect(await disconnectManagedToolkit(port, params)).toEqual({ deleted: 0 });
    expect(calls.deleted).toEqual([]);
  });
});

describe("isAliasConflict", () => {
  it("knows a taken alias by its error, a 409, or its wording", () => {
    expect(isAliasConflict(new AliasConflictError())).toBe(true);
    expect(isAliasConflict({ status: 409 })).toBe(true);
    expect(isAliasConflict(new Error("alias must be unique per entity and toolkit"))).toBe(true);
    expect(isAliasConflict(new Error("network timeout"))).toBe(false);
  });
});
