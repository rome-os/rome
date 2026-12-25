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
  rs.unstubAllGlobals();
  localStorage.clear();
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
  /** Holds the first load of the team, which answers with the team as it was asked. */
  pendingLoad?: Promise<void>;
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
      const asked = structuredClone(team);
      if (options.pendingLoad) await options.pendingLoad;
      if (failedLoads > 0) {
        failedLoads--;
        return respond(502, { error: "bad gateway" });
      }
      return ok(asked);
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
        invitedEmail: email ?? null,
        sentTo: sent ? (email ?? null) : null,
        undeliveredTo: email && options.emailOutcome === "failed" ? email : null,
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

function inviteField() {
  return screen.findByRole("textbox", { name: "Email" });
}

describe("SettingsPage Team tab", () => {
  it("lists the members with whether they signed in, and the invites waiting", async () => {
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
          {
            id: "invite-2",
            path: `/join/${TOKEN}`,
            url: null,
            expiresAt: new Date(Date.now() + 2 * DAY + 60_000).toISOString(),
            sentTo: null,
          },
        ],
      },
    });
    renderSettings("/settings/team");

    const members = await screen.findByRole("list", { name: "Members" });
    const ada = within(members).getByText("ada@example.com").closest("li") as HTMLElement;
    expect(within(ada).getByText("Active")).toBeTruthy();
    const lin = within(members).getByText("lin@example.com").closest("li") as HTMLElement;
    expect(within(lin).getByText("Not signed in yet")).toBeTruthy();
    expect(
      within(lin).getByText("Added by email. Gets in by signing in with this address."),
    ).toBeTruthy();

    const pending = screen.getByRole("list", { name: "Pending invites" });
    const emailed = within(pending).getByText("grace@example.com").closest("li") as HTMLElement;
    expect(within(emailed).getByText("Invite sent · expires in 6 days")).toBeTruthy();
    expect(within(emailed).getByRole("button", { name: "Resend" })).toBeTruthy();
    const link = within(pending).getByText("Invite link").closest("li") as HTMLElement;
    expect(within(link).getByText("Not emailed · expires in 2 days")).toBeTruthy();
    // A link that went to no address has nothing to resend.
    expect(within(link).queryByRole("button", { name: "Resend" })).toBeNull();
    cleanup();

    renderSettings("/settings/advanced");
    await screen.findByRole("heading", { level: 2, name: "Access and privacy" });
    expect(screen.queryByText("ada@example.com")).toBeNull();
  });

  it("shows the guardian and each person's Rome Cloud picture, else their first letter", async () => {
    class LoadedImage extends EventTarget {
      complete = true;
      naturalWidth = 32;
      src = "";
    }
    rs.stubGlobal("Image", LoadedImage);
    mockBackend({
      team: {
        cloudEmailAccess: ["ada@example.com", "lin@example.com"],
        guardian: {
          name: "Ray",
          email: "ray@example.com",
          avatarUrl: "https://pic.example/ray.png",
        },
        avatars: { "ada@example.com": "https://pic.example/ada.png" },
      },
    });
    renderSettings("/settings/team");

    // Discord is off here: the guardian's row does not depend on it.
    const members = await screen.findByRole("list", { name: "Members" });
    const ray = within(members).getByText("Ray").closest("li") as HTMLElement;
    expect(within(ray).getByText("ray@example.com")).toBeTruthy();
    await waitFor(() =>
      expect(ray.querySelector('[data-slot="avatar-image"]')?.getAttribute("src")).toBe(
        "https://pic.example/ray.png",
      ),
    );
    const ada = within(members).getByText("ada@example.com").closest("li") as HTMLElement;
    await waitFor(() =>
      expect(ada.querySelector('[data-slot="avatar-image"]')?.getAttribute("src")).toBe(
        "https://pic.example/ada.png",
      ),
    );
    const lin = within(members).getByText("lin@example.com").closest("li") as HTMLElement;
    expect(lin.querySelector('[data-slot="avatar-image"]')).toBeNull();
    expect(lin.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("L");
    // The members' count leaves the guardian out.
    expect(screen.getByRole("heading", { name: "Members" }).parentElement?.textContent).toBe(
      "Members2",
    );
  });

  it("names the guardian by email when no name is set", async () => {
    mockBackend({
      team: { guardian: { name: null, email: "ray@example.com", avatarUrl: null } },
    });
    renderSettings("/settings/team");

    const members = await screen.findByRole("list", { name: "Members" });
    const ray = within(members).getByText("ray@example.com").closest("li") as HTMLElement;
    expect(ray.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("R");
  });

  it("shows no pending card when no invite waits", async () => {
    mockBackend();
    renderSettings("/settings/team");
    await screen.findByText("ada@example.com");
    expect(screen.queryByText("Pending invites")).toBeNull();
  });

  it("emails an invite from the field and lists it", async () => {
    const toastSuccess = rs.spyOn(toast, "success");
    const { calls } = mockBackend();
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.type(await inviteField(), "lin@example.com{Enter}");

    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Invite sent to lin@example.com"),
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([
      { method: "POST", url: "/api/team/invites", body: { email: "lin@example.com" } },
    ]);
    expect(((await inviteField()) as HTMLInputElement).value).toBe("");
    const pending = await screen.findByRole("list", { name: "Pending invites" });
    expect(within(pending).getByText("lin@example.com")).toBeTruthy();
  });

  it("hands over the link when the email could not be sent", async () => {
    mockBackend({ emailOutcome: "failed" });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.type(await inviteField(), "lin@example.com");
    await user.click(screen.getByRole("button", { name: "Send invite" }));

    expect(await screen.findByText("Couldn't email lin@example.com")).toBeTruthy();
    expect(
      screen.getByText(
        "They can sign in to this Rome with the invited email or use the link below.",
      ),
    ).toBeTruthy();
    const field = screen.getByLabelText("Invite link") as HTMLInputElement;
    expect(field.value).toBe(`https://team.example/join/${TOKEN}`);

    // The pending invite keeps the address, to email it again.
    const pending = await screen.findByRole("list", { name: "Pending invites" });
    const row = within(pending).getByText("lin@example.com").closest("li") as HTMLElement;
    expect(within(row).getByText("Email not delivered · direct sign-in available")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Retry email" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Resend" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByLabelText("Invite link")).toBeNull();
  });

  it("shows the invited address without a retry when email is unavailable", async () => {
    mockBackend({ emailOutcome: "unavailable" });
    renderSettings("/settings/team");
    await userEvent.setup().type(await inviteField(), "lin@example.com{Enter}");
    const pending = await screen.findByRole("list", { name: "Pending invites" });
    expect(within(pending).getByText("lin@example.com")).toBeTruthy();
    expect(within(pending).queryByRole("button", { name: /Retry email|Resend/ })).toBeNull();
  });

  it("sends once when Enter is pressed again while the invite is on its way", async () => {
    let release = () => {};
    const pendingCreate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { calls } = mockBackend({ pendingCreate });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const field = await inviteField();
    await user.type(field, "lin@example.com{Enter}");
    await user.type(field, "{Enter}{Enter}");
    release();

    await waitFor(() => expect((field as HTMLInputElement).value).toBe(""));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("sends an invite only once the team is read, so the list shows it", async () => {
    let release = () => {};
    const pendingLoad = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { calls } = mockBackend({ pendingLoad });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    const field = await inviteField();
    await user.type(field, "lin@example.com{Enter}");
    const send = screen.getByRole("button", { name: "Send invite" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);

    release();
    await waitFor(() => expect(send.disabled).toBe(false));
    await user.type(field, "{Enter}");
    const pending = await screen.findByRole("list", { name: "Pending invites" });
    expect(within(pending).getByText("lin@example.com")).toBeTruthy();
  });

  it("refuses an invalid address without asking core", async () => {
    const { calls } = mockBackend();
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.type(await inviteField(), "not-an-email{Enter}");

    expect(screen.getByText("Enter a valid email address.")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("says when too many links wait to be used", async () => {
    mockBackend({ createError: "too_many_invites" });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.type(await inviteField(), "lin@example.com{Enter}");

    expect(
      await screen.findByText("Up to 20 invite links can wait at once. Revoke one first."),
    ).toBeTruthy();
  });

  it("asks before it removes a person, then removes only them, on the server", async () => {
    const { calls } = mockBackend({
      team: { cloudEmailAccess: ["ada@example.com", "lin@example.com"] },
    });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Actions for lin@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove lin@example.com?" });
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method !== "GET")).toEqual([
        { method: "DELETE", url: "/api/team/members/lin%40example.com", body: undefined },
      ]),
    );
    await waitFor(() => expect(screen.queryByText("lin@example.com")).toBeNull());
  });

  it("keeps a person when the removal is cancelled", async () => {
    const { calls } = mockBackend({
      team: { cloudEmailAccess: ["ada@example.com", "lin@example.com"] },
    });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Actions for lin@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove lin@example.com?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(screen.getByText("lin@example.com")).toBeTruthy();
  });

  it("revokes a link once confirmed", async () => {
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

    await user.click(
      await screen.findByRole("button", { name: "Revoke the invite for Invite link" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Revoke the invite for Invite link?",
    });
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Revoke" }));

    await waitFor(() =>
      expect(calls.filter((call) => call.method === "DELETE")).toEqual([
        { method: "DELETE", url: "/api/team/invites/invite-1", body: undefined },
      ]),
    );
    await waitFor(() => expect(screen.queryByText("Pending invites")).toBeNull());
  });

  it("keeps an address typed before the team fails to load", async () => {
    let release = () => {};
    const pendingLoad = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockBackend({ pendingLoad, failedLoads: 1 });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    await user.type(await inviteField(), "lin@example.com");
    release();
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(((await inviteField()) as HTMLInputElement).value).toBe("lin@example.com");
  });

  it("keeps a member's own row in place until it is known which one is theirs", async () => {
    localStorage.setItem("rome.loading-count.team.github", "1");
    let identify!: (value: Response) => void;
    const identity = new Promise<Response>((resolve) => {
      identify = resolve;
    });
    const { team } = mockBackend();
    const answer = rs.mocked(globalThis.fetch).getMockImplementation() as typeof fetch;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/me") return identity;
      if (path === "/api/team/github") {
        return ok({ member: true, available: true, choice: "undecided", account: null });
      }
      return answer(input, init);
    }) as typeof fetch);
    renderSettings("/settings/team");

    const send = await screen.findByRole("button", { name: "Send invite" });
    await userEvent.type(await inviteField(), "lin@example.com");
    // The team is read, so an invite can go, but the rows still hold their place.
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole("status", { name: "Loading settings..." })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Members" })).toBeNull();

    identify(ok({ kind: "visitor", email: team.cloudEmailAccess[0] }));
    const members = await screen.findByRole("list", { name: "Members" });
    expect(within(members).getByText("Connect more platforms")).toBeTruthy();
  });

  it("shows a failed load with a retry", async () => {
    mockBackend({ failedLoads: 1 });
    renderSettings("/settings/team");
    const user = userEvent.setup();

    expect(await screen.findByText("Failed to load the team")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Email" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("ada@example.com")).toBeTruthy();
  });
});
