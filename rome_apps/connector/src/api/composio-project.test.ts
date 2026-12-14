import { describe, expect, it, rs } from "@rstest/core";

import { ensurePinnedProject, type PinDeps, romePinStore } from "./composio-project.js";

/** The pin's dependencies over fakes: an in-memory store, two projects, and which one holds an endpoint. */
function deps(
  over: { endpointIn?: string; storedEndpoint?: string; apiKey?: string; orgId?: string } = {},
) {
  const store = new Map<string, string>();
  const rome = new Map<string, unknown>();
  if (over.storedEndpoint) store.set("webhookEndpointId", over.storedEndpoint);
  const listProjects = rs.fn(async () => [
    { id: "pr_default", name: "Default" },
    { id: "pr_used", name: "Used" },
  ]);
  const value: PinDeps = {
    pin: romePinStore(
      {
        get: async <T>(key: string) => (rome.get(key) as T) ?? null,
        set: async (key, v) => {
          rome.set(key, v);
        },
      },
      { get: async (key) => store.get(key) ?? null },
    ),
    store: { get: async (key) => store.get(key) ?? null },
    apiKey: over.apiKey ?? "uak_test",
    orgId: async () => over.orgId ?? "ok_org",
    listProjects,
    clientFor: (project) => ({
      defaultProject: async () => ({
        projectId: "pr_default",
        projectName: "Default",
        orgId: "org-uuid",
      }),
      // With no project named, the key reaches its default project.
      webhookSubscriptionExists: async (id) =>
        (project?.projectId ?? "pr_default") === over.endpointIn && id === over.storedEndpoint,
    }),
  };
  return { value, store, rome, listProjects };
}

describe("ensurePinnedProject", () => {
  it("keeps a Rome that already registered a webhook on the project that holds it", async () => {
    const d = deps({ storedEndpoint: "ws_1", endpointIn: "pr_used" });
    await expect(ensurePinnedProject(d.value)).resolves.toEqual({
      orgId: "ok_org",
      projectId: "pr_used",
      projectName: "Used",
    });
    await expect(d.value.pin.read()).resolves.toMatchObject({ projectId: "pr_used" });
  });

  it("pins the default when no project holds the stored endpoint", async () => {
    const d = deps({ storedEndpoint: "ws_gone" });
    await expect(ensurePinnedProject(d.value)).resolves.toMatchObject({ projectId: "pr_default" });
  });

  it("pins the default without listing projects when no endpoint is stored", async () => {
    const d = deps();
    await expect(ensurePinnedProject(d.value)).resolves.toMatchObject({
      orgId: "ok_org",
      projectId: "pr_default",
    });
    expect(d.listProjects).not.toHaveBeenCalled();
  });

  it("keeps an existing pin, and pins nothing for a project key", async () => {
    const d = deps({ storedEndpoint: "ws_1", endpointIn: "pr_used" });
    d.store.set(
      "composioProject",
      JSON.stringify({ orgId: "ok_org", projectId: "pr_kept", projectName: "Kept" }),
    );
    await expect(ensurePinnedProject(d.value)).resolves.toMatchObject({ projectId: "pr_kept" });
    const project = deps({ apiKey: "ak_test" });
    await expect(ensurePinnedProject(project.value)).resolves.toBeNull();
    expect(project.rome.has("composioProject")).toBe(false);
  });

  it("pins again when the pin belongs to another organization than the signed-in one", async () => {
    const d = deps({ orgId: "ok_new_account", storedEndpoint: "ws_1", endpointIn: "pr_used" });
    d.store.set(
      "composioProject",
      JSON.stringify({ orgId: "ok_old_account", projectId: "pr_kept", projectName: "Kept" }),
    );
    await expect(ensurePinnedProject(d.value)).resolves.toEqual({
      orgId: "ok_new_account",
      projectId: "pr_used",
      projectName: "Used",
    });
  });

  it("pins nothing while discovery fails, then pins the project that holds the endpoint", async () => {
    const d = deps({ storedEndpoint: "ws_1", endpointIn: "pr_used" });
    d.listProjects.mockRejectedValueOnce(new Error("composio dev projects list failed"));
    await expect(ensurePinnedProject(d.value)).rejects.toThrow("projects list failed");
    expect(d.rome.has("composioProject")).toBe(false);
    await expect(ensurePinnedProject(d.value)).resolves.toMatchObject({ projectId: "pr_used" });
  });

  it("pins the default over HTTP, without the CLI, when the default project holds the endpoint", async () => {
    const d = deps({ storedEndpoint: "ws_1", endpointIn: "pr_default" });
    await expect(ensurePinnedProject(d.value)).resolves.toMatchObject({ projectId: "pr_default" });
    expect(d.listProjects).not.toHaveBeenCalled();
  });
});

describe("romePinStore", () => {
  it("moves a pin this app kept in its own settings into Rome's, where core reads it", async () => {
    const d = deps();
    d.store.set(
      "composioProject",
      JSON.stringify({ orgId: "ok_org", projectId: "pr_kept", projectName: "Kept" }),
    );
    await expect(d.value.pin.read()).resolves.toMatchObject({ projectId: "pr_kept" });
    expect(d.rome.get("composioProject")).toEqual({
      orgId: "ok_org",
      projectId: "pr_kept",
      projectName: "Kept",
    });
  });
});
