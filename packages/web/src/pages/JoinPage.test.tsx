// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import JoinPage from "./JoinPage";

const TOKEN = "t".repeat(43);

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function respond(status: number, json: unknown): Response {
  return { ok: status < 400, status, json: async () => json } as Response;
}

function mockInvite(found: boolean) {
  const starts: unknown[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url === `/api/auth/visitor/invites/${TOKEN}`) {
      return found
        ? respond(200, { inviter: "Ray", expiresAt: new Date().toISOString() })
        : respond(404, { error: "invite_invalid" });
    }
    if (url === "/api/auth/visitor/start") {
      starts.push(JSON.parse(String(init?.body)));
      return respond(404, { error: "invite_invalid" });
    }
    return respond(404, {});
  }) as typeof fetch);
  return { starts };
}

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/join/:token" element={<JoinPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("JoinPage", () => {
  it("names who invited and starts the Rome Cloud sign-in through the link", async () => {
    const { starts } = mockInvite(true);
    renderAt(`/join/${TOKEN}`);
    const user = userEvent.setup();

    expect(
      await screen.findByRole("heading", { name: "Ray invited you to their Rome" }),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Continue with Rome Cloud" }));

    await waitFor(() => expect(starts).toEqual([{ scope: "join", token: TOKEN }]));
  });

  it("says a link that no longer works is gone", async () => {
    mockInvite(false);
    renderAt(`/join/${TOKEN}`);
    expect(
      await screen.findByRole("heading", { name: "This invite link no longer works" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue with Rome Cloud" })).toBeNull();
  });

  it("says the link is gone when the sign-in came back refused", async () => {
    mockInvite(true);
    renderAt(`/join/${TOKEN}?visitor=error&reason=invite`);
    expect(
      await screen.findByRole("heading", { name: "This invite link no longer works" }),
    ).toBeTruthy();
  });
});
