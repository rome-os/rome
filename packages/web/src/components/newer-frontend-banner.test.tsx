// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import i18n from "@/i18n";
import * as draftStorage from "@/lib/chat-draft-storage" with { rstest: "importActual" };
import { useHoldReload } from "@/lib/reload-holds";
import { NewerFrontendBanner } from "./newer-frontend-banner";

const status = {
  scripts: null as string | null,
  inCall: false,
  unstored: false,
  version: "1.1.257" as string | null,
};

rs.mock("@/hooks/use-concierge", () => ({
  useConciergeName: () => "JessieRome",
}));
rs.mock("@/hooks/use-newer-frontend", () => ({
  useNewerFrontend: () => status.scripts,
}));
rs.mock("@/lib/chat-draft-storage", () => ({
  ...draftStorage,
  holdsUnsavedDrafts: () => status.unstored,
}));
rs.mock("@/lib/voice-conversation/call", () => ({
  useVoiceCallSelect: (pick: (call: { active: boolean }) => unknown) =>
    pick({ active: status.inCall }),
}));

let reload: ReturnType<typeof rs.fn>;

function Page({ held = false, suppressed = false }: { held?: boolean; suppressed?: boolean }) {
  const navigate = useNavigate();
  useHoldReload(held);
  return (
    <>
      <NewerFrontendBanner suppressed={suppressed} />
      <button type="button" onClick={() => navigate("/memory")}>
        Memory
      </button>
      <button type="button" onClick={() => navigate("/projects")}>
        Projects
      </button>
      <button type="button" onClick={() => navigate("/chat/c1", { replace: true })}>
        Name the chat
      </button>
      <button type="button" onClick={() => navigate("/chat/c2", { state: { send: "hi" } })}>
        Send from an app
      </button>
    </>
  );
}

const UPDATED = "JessieRome was updated to 1.1.257.";

function open(props: { held?: boolean; suppressed?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (page: { held?: boolean; suppressed?: boolean }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chat"]}>
        <Page {...page} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(props));
  return {
    ...view,
    rerender: (next: { held?: boolean; suppressed?: boolean }) => view.rerender(tree(next)),
  };
}

function notice() {
  return screen.queryByRole("status");
}

function go(name: string) {
  act(() => fireEvent.click(screen.getByRole("button", { name })));
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  status.scripts = null;
  status.inCall = false;
  status.unstored = false;
  status.version = "1.1.257";
  reload = rs.fn();
  rs.stubGlobal("location", { ...window.location, reload });
  rs.stubGlobal("fetch", async () => Response.json({ version: status.version }));
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  rs.unstubAllGlobals();
});

describe("NewerFrontendBanner", () => {
  it("shows nothing and leaves navigation alone while the page is current", () => {
    open();
    go("Memory");
    expect(notice()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("names the agent and the version, and offers a reload", async () => {
    status.scripts = "/static/js/index.3c.js";
    open();
    expect((await screen.findByText(UPDATED, { exact: false })).textContent).toBe(
      `${UPDATED} Reload to use the latest version.`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("says only that the agent was updated when the server has no version", async () => {
    status.scripts = "/static/js/index.3c.js";
    status.version = null;
    open();
    expect(await screen.findByText("JessieRome was updated.", { exact: false })).toBeTruthy();
  });

  it("loads the newer frontend with the next page, once", () => {
    status.scripts = "/static/js/index.3c.js";
    open();
    expect(reload).not.toHaveBeenCalled();
    go("Memory");
    expect(reload).toHaveBeenCalledTimes(1);
    // A reload that still brought the earlier frontend: the banner stays, no loop.
    go("Projects");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(notice()).toBeTruthy();
  });

  it("waits while a reload would cut something short", () => {
    status.scripts = "/static/js/index.3c.js";
    const page = open({ held: true });
    go("Memory");
    expect(reload).not.toHaveBeenCalled();
    page.rerender({});
    go("Projects");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("leaves the app's own address changes alone", () => {
    status.scripts = "/static/js/index.3c.js";
    open();
    go("Name the chat");
    go("Send from an app");
    expect(reload).not.toHaveBeenCalled();
    go("Memory");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits while a draft holds files storage cannot keep", () => {
    status.scripts = "/static/js/index.3c.js";
    status.unstored = true;
    open();
    go("Memory");
    expect(reload).not.toHaveBeenCalled();
  });

  it("waits while a voice conversation goes on, and leaves the spot to its capsule", () => {
    status.scripts = "/static/js/index.3c.js";
    status.inCall = true;
    open();
    go("Memory");
    expect(reload).not.toHaveBeenCalled();
    expect(notice()).toBeNull();
  });

  it("can be dismissed, and steps aside for the upgrade banner", () => {
    status.scripts = "/static/js/index.3c.js";
    const page = open();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(notice()).toBeNull();
    page.unmount();
    open({ suppressed: true });
    expect(notice()).toBeNull();
  });
});
