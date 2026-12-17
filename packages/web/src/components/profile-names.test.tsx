// @rstest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, it, expect, rs } from "@rstest/core";
import i18n from "@/i18n";
import { DASHBOARD_IDENTITY_QUERY_KEY } from "@/hooks/use-dashboard-identity";
import { ProfileNames } from "./profile-names";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function setup(kind: string) {
  const client = new QueryClient();
  const settings = { agentName: "Nova", guardianName: "Alex" };
  const writes: unknown[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) === "/api/auth/me")
      return Response.json({ kind, displayName: settings.guardianName });
    if (init?.method === "PUT") {
      const patch = JSON.parse(String(init.body));
      writes.push(patch);
      Object.assign(settings, patch);
    }
    return Response.json(settings);
  });
  render(
    <QueryClientProvider client={client}>
      <ProfileNames />
    </QueryClientProvider>,
  );
  return { client, writes };
}

it("updates the greeting identity and saves only the names that changed", async () => {
  const { client, writes } = setup("guardian");
  const user = userEvent.setup();
  const owner = await screen.findByLabelText("Your name");
  const agent = screen.getByLabelText("Agent name");
  const save = screen.getByRole("button", { name: "Save" });
  await user.clear(owner);
  expect(save.hasAttribute("disabled")).toBe(true);
  await user.type(owner, " Alice Jones ");
  await user.click(save);
  await waitFor(() =>
    expect(client.getQueryData(DASHBOARD_IDENTITY_QUERY_KEY)).toMatchObject({
      displayName: "Alice Jones",
    }),
  );
  await user.clear(agent);
  await user.type(agent, "Luna");
  await user.click(save);
  await screen.findByDisplayValue("Luna");
  await waitFor(() =>
    expect(writes).toEqual([{ guardianName: "Alice Jones" }, { agentName: "Luna" }]),
  );
});

it("keeps the profile fields hidden from members", async () => {
  const { client } = setup("visitor");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.queryByRole("textbox")).toBeNull();
});
