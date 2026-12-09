// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import i18n from "@/i18n";
import * as draftStorage from "@/lib/chat-draft-storage" with { rstest: "importActual" };
import { useHoldReload } from "@/lib/reload-holds";
import { NewerFrontendBanner } from "./newer-frontend-banner";

const status = { scripts: null as string | null, inCall: false, unstored: false };

rs.mock("@/hooks/use-newer-frontend", () => ({
  useNewerFrontend: () => status.scripts,
}));
rs.mock("@/lib/chat-draft-storage", () => ({
  ...draftStorage,
  holdsUnstoredDraftFiles: () => status.unstored,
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

function open(props: { held?: boolean; suppressed?: boolean } = {}) {
  return render(
    <MemoryRouter initialEntries={["/chat"]}>
      <Page {...props} />
    </MemoryRouter>,
  );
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
  reload = rs.fn();
  rs.stubGlobal("location", { ...window.location, reload });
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
    expect(screen.queryByText("Rome was updated")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("offers a reload once a newer frontend is served", () => {
    status.scripts = "/static/js/index.3c.js";
    open();
    expect(screen.getByText("Rome was updated")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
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
    expect(screen.getByText("Rome was updated")).toBeTruthy();
  });

  it("waits while a reload would cut something short", () => {
    status.scripts = "/static/js/index.3c.js";
    const page = open({ held: true });
    go("Memory");
    expect(reload).not.toHaveBeenCalled();
    page.rerender(
      <MemoryRouter initialEntries={["/chat"]}>
        <Page />
      </MemoryRouter>,
    );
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

  it("waits while a voice conversation goes on", () => {
    status.scripts = "/static/js/index.3c.js";
    status.inCall = true;
    open();
    go("Memory");
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText("Rome was updated")).toBeTruthy();
  });

  it("can be dismissed, and steps aside for the upgrade banner", () => {
    status.scripts = "/static/js/index.3c.js";
    const page = open();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Rome was updated")).toBeNull();
    page.unmount();
    open({ suppressed: true });
    expect(screen.queryByText("Rome was updated")).toBeNull();
  });
});
