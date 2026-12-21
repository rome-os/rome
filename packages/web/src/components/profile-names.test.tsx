// @rstest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, it, expect, rs } from "@rstest/core";
import i18n from "@/i18n";
import { DASHBOARD_IDENTITY_QUERY_KEY } from "@/hooks/use-dashboard-identity";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import { toast } from "sonner";
import { ProfileNames } from "./profile-names";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
const originalLocation = window.location.href;
afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
});

function setup(kind: string, fail = false) {
  const client = new QueryClient();
  const settings = { agentName: "Nova", guardianName: "Alex" };
  const writes: unknown[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) === "/api/auth/me")
      return Response.json({ kind, displayName: settings.guardianName });
    if (init?.method === "PUT") {
      if (fail) return Response.json({ error: "Guardian session required" }, { status: 403 });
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

it("shows the server error and keeps the unsaved draft", async () => {
  const show = rs.spyOn(toast, "error");
  setup("guardian", true);
  const user = userEvent.setup();
  const agent = await screen.findByLabelText("Agent name");
  await user.type(agent, "2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(show).toHaveBeenCalledWith("Guardian session required"));
  expect(screen.getByDisplayValue("Nova2")).toBeTruthy();
});

it("keeps the profile fields hidden from members", async () => {
  const { client } = setup("visitor");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.queryByRole("textbox")).toBeNull();
});

it.each([
  "failure before reveal",
  "failure after reveal",
  "success",
])("shows both profile names with a warm identity %s", async (outcome) => {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeiOS/1");
  window.history.replaceState(null, "", "/settings/general?romePrerender=1");
  prepareSettingsPrerender();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const firstRead = Promise.withResolvers<Response>();
  let reads = 0;
  const guardian = { kind: "guardian", displayName: "Alex" };
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== "/api/auth/me") return Response.json({ agentName: "Nova" });
    reads += 1;
    return reads === 1 ? firstRead.promise : Response.json(guardian);
  });
  render(
    <QueryClientProvider client={client}>
      <ProfileNames />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(reads).toBe(1));
  const failed = outcome !== "success";
  const reply = failed ? new Response(null, { status: 503 }) : Response.json(guardian);
  if (outcome !== "failure after reveal") await act(async () => firstRead.resolve(reply));
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  if (outcome === "failure after reveal") await act(async () => firstRead.resolve(reply));

  expect(await screen.findByLabelText("Your name")).toHaveProperty("value", "Alex");
  expect(screen.getByLabelText("Agent name")).toHaveProperty("value", "Nova");
  expect(reads).toBe(failed ? 2 : 1);
});
