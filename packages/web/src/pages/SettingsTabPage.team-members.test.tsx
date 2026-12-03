// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { DashboardAccessView, TeamInvite } from "@rome/api-types/dashboard-access";
import i18n from "@/i18n";
import { toast } from "sonner";
import SettingsPage from "./SettingsTabPage";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const DAY = 86_400_000;
const TOKEN = "t".repeat(43);

function respond(status: number, json: unknown): Response {
  return { ok: status < 400, status, json: async () => structuredClone(json) } as Response;
}

const ok = (json: unknown) => respond(200, json);

interface BackendOptions {
  team?: Partial<DashboardAccessView>;
  /** What an invite's email comes back as. */
  emailOutcome?: "sent" | "failed" | "unavailable";
  createError?: string;
  /** Holds every invite request until it settles. */
  pendingCreate?: Promise<void>;
  /** How many loads of the team fail before one succeeds. */
  failedLoads?: number;
}

function mockBackend(options: BackendOptions = {}) {
  const team: DashboardAccessView = {
    cloudEmailAccess: ["ada@example.com"],
    joined: ["ada@example.com"],
    invites: [],
    ...options.team,
  };
  const calls: { method: string; url: string; body: unknown }[] = [];
  let failedLoads = options.failedLoads ?? 0;
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === "/api/dashboard-access" || url.startsWith("/api/team/")) {
      calls.push({ method, url, body });
    }
    if (url === "/api/settings") return ok({});
    if (url === "/api/public-access") return ok({ allowedApps: [], cloudEmailAccess: {} });
    if (url === "/api/dashboard-access") {
      if (method === "PUT") {
        team.cloudEmailAccess = (body as { cloudEmailAccess: string[] }).cloudEmailAccess;
        return ok({ ok: true });
      }
      if (failedLoads > 0) {
        failedLoads--;
        return respond(502, { error: "bad gateway" });
      }
      return ok(team);
    }
    const member = url.match(/^\/api\/team\/members\/([^/]+)$/);
    if (member && method === "DELETE") {
      const email = decodeURIComponent(member[1]);
      team.cloudEmailAccess = team.cloudEmailAccess.filter((entry) => entry !== email);
      return ok({ ok: true });
    }
    if (url === "/api/team/invites" && method === "POST") {
      if (options.pendingCreate) await options.pendingCreate;
      if (options.createError) return respond(409, { error: options.createError });
      const email = (body as { email?: string }).email;
      const sent = email !== undefined && (options.emailOutcome ?? "sent") === "sent";
      const invite: TeamInvite = {
        id: `invite-${team.invites.length + 1}`,
        path: `/join/${TOKEN}`,
        url: null,
        expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
        sentTo: sent ? (email ?? null) : null,
      };
      team.invites.push(invite);
      return respond(201, {
        invite,
        url: `https://team.example/join/${TOKEN}`,
        ...(email ? { email: options.emailOutcome ?? "sent" } : {}),
      });
    }
    const revoke = url.match(/^\/api\/team\/invites\/([^/]+)$/);
    if (revoke && method === "DELETE") {
      team.invites = team.invites.filter((invite) => invite.id !== revoke[1]);
      return ok({ ok: true });
    }
    return ok({});
  }) as typeof fetch);
  return { calls, team };
}

function renderSettings(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openInvite(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Invite" }));
  return screen.findByRole("dialog");
}

describe("SettingsPage Team tab", () => {
  it("shows each person with whether they joined, and the links waiting to be used", async () => {
    mockBackend({
      team: {
        cloudEmailAccess: ["ada@example.com", "lin@example.com"],
        joined: ["ada@example.com"],
        invites: [
          {
            id: "invite-1",
            path: `/join/${TOKEN}`,
            url: null,
            expiresAt: new Date(Date.now() + 6 * DAY + 60_000).toISOString(),
            sentTo: "grace@example.com",
          },
        ],
      },
    });
    renderSettings("/settings/team");

    expect(
      await screen.findByText("People", { selector: "[data-slot=form-row-label]" }),
    ).toBeTruthy();
    const ada = (await screen.findByText("ada@example.com")).closest("li") as HTMLElement;
    expect(within(ada).getByText("Joined")).toBeTruthy();
    const lin = screen.getByText("lin@example.com").closest("li") as HTMLElement;
    expect(within(lin).getByText("Not signed in yet")).toBeTruthy();
    const link = screen.getByText("Sent to grace@example.com").closest("li") as HTMLElement;
    expect(within(link).getByText("Expires in 6 days")).toBeTruthy();
    cleanup();

    renderSettings("/settings/advanced");
    await screen.findByRole("heading", { level: 2, name: "Access and privacy" });
    expect(screen.queryByText("ada@example.com")).toBeNull();
  });

  it("emails an invite from the dialog and lists it", async () => {
    const toastSuccess = rs.spyOn(toast, "success");
    const { calls } = mockBackend();
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const dialog = await openInvite(user);
    await user.type(within(dialog).getByLabelText("Email"), "lin@example.com{Enter}");

    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Invite sent to lin@example.com"),
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([
      { method: "POST", url: "/api/team/invites", body: { email: "lin@example.com" } },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Sent to lin@example.com")).toBeTruthy();
  });

  it("hands over the link when the email could not be sent", async () => {
    mockBackend({ emailOutcome: "failed" });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const dialog = await openInvite(user);
    await user.type(within(dialog).getByLabelText("Email"), "lin@example.com");
    await user.click(within(dialog).getByRole("button", { name: "Send invite" }));

    expect(
      await within(dialog).findByText("The email couldn't be sent. Send this link yourself."),
    ).toBeTruthy();
    const field = within(dialog).getByLabelText("Invite link") as HTMLInputElement;
    expect(field.value).toBe(`https://team.example/join/${TOKEN}`);
  });

  it("sends once when Enter is pressed again while the invite is on its way", async () => {
    let release = () => {};
    const pendingCreate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { calls } = mockBackend({ pendingCreate });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const dialog = await openInvite(user);
    const field = within(dialog).getByLabelText("Email");
    await user.type(field, "lin@example.com{Enter}");
    await user.type(field, "{Enter}{Enter}");
    release();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("refuses an invalid address without asking core", async () => {
    const { calls } = mockBackend();
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const dialog = await openInvite(user);
    await user.type(within(dialog).getByLabelText("Email"), "not-an-email{Enter}");

    expect(within(dialog).getByText("Enter a valid email address.")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("says when too many links wait to be used", async () => {
    mockBackend({ createError: "too_many_invites" });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const dialog = await openInvite(user);
    await user.type(within(dialog).getByLabelText("Email"), "lin@example.com{Enter}");

    expect(
      await within(dialog).findByText("Up to 20 invite links can wait at once. Revoke one first."),
    ).toBeTruthy();
  });

  it("removes only the chosen person, on the server", async () => {
    const { calls } = mockBackend({
      team: { cloudEmailAccess: ["ada@example.com", "lin@example.com"] },
    });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Actions for lin@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));

    await waitFor(() =>
      expect(calls.filter((call) => call.method !== "GET")).toEqual([
        { method: "DELETE", url: "/api/team/members/lin%40example.com", body: undefined },
      ]),
    );
    await waitFor(() => expect(screen.queryByText("lin@example.com")).toBeNull());
  });

  it("revokes a link", async () => {
    const { calls } = mockBackend({
      team: {
        invites: [
          {
            id: "invite-1",
            path: `/join/${TOKEN}`,
            url: null,
            expiresAt: new Date(Date.now() + 6 * DAY).toISOString(),
            sentTo: null,
          },
        ],
      },
    });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Invite link actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));

    await waitFor(() =>
      expect(calls.filter((call) => call.method === "DELETE")).toEqual([
        { method: "DELETE", url: "/api/team/invites/invite-1", body: undefined },
      ]),
    );
    await waitFor(() => expect(screen.queryByText("Invite link")).toBeNull());
  });

  it("shows a failed load with a retry", async () => {
    mockBackend({ failedLoads: 1 });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    expect(await screen.findByText("Failed to load the team")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invite" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("ada@example.com")).toBeTruthy();
  });
});
