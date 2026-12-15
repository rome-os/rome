// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { WorkspaceContextChips } from "@/components/chat/composer/WorkspaceContextChips";
import { AppWidget } from "./AppWidget";
import {
  createWorkspaceContextRegistry,
  WorkspaceContextRegistryContext,
} from "./workspace-context";

const catalog = rs.hoisted(() => ({
  apps: null as { id: string; displayName: string }[] | null,
}));
rs.mock("@/hooks/use-apps", () => ({ useAppsList: () => ({ apps: catalog.apps }) }));
rs.mock("@/lib/analytics", () => ({ trackWidgetRender: rs.fn() }));
// The app's catalog stream: the change handler the tab gave it, and whether it opened.
const stream = rs.hoisted(() => ({ onChange: null as (() => void) | null, enabled: false }));
rs.mock("@/hooks/use-app-catalog-events", () => ({
  useAppCatalogEvents: (_appId: string, enabled: boolean, onChange: () => void) => {
    stream.enabled = enabled;
    stream.onChange = onChange;
  },
}));
const auth = rs.hoisted(() => ({ signedIn: true }));
rs.mock("@/lib/auth-state", () => ({
  useAuthStateSnapshot: () => ({ bootstrap: null }),
  hasSession: () => auth.signedIn,
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  catalog.apps = null;
  auth.signedIn = true;
  stream.onChange = null;
});
afterEach(cleanup);

function renderWorkspace() {
  const registry = createWorkspaceContextRegistry();
  const content = () => (
    <WorkspaceContextRegistryContext.Provider value={registry}>
      <AppWidget appId="notes" placementId="placement-1" dragging={false} />
      <WorkspaceContextChips />
    </WorkspaceContextRegistryContext.Provider>
  );
  const view = render(content());
  return { ...view, refresh: () => view.rerender(content()) };
}

describe("workspace app names", () => {
  it("replaces generic frame and chip labels without remounting the iframe", () => {
    const view = renderWorkspace();
    const iframe = screen.getByTitle("Apps");
    expect(screen.getByText("Apps")).toBeTruthy();
    expect(screen.queryByText("notes")).toBeNull();

    catalog.apps = [{ id: "notes", displayName: "Personal Notes" }];
    view.refresh();
    expect(screen.getByTitle("Personal Notes")).toBe(iframe);
    expect(screen.getByText("Personal Notes")).toBeTruthy();

    // A cached catalog stays usable during refetches and refetch errors.
    view.refresh();
    expect(screen.getByTitle("Personal Notes")).toBe(iframe);
    expect(screen.getByText("Personal Notes")).toBeTruthy();
  });

  it("keeps generic labels when the initial catalog request has no data", () => {
    const view = renderWorkspace();
    view.refresh();
    expect(screen.getByTitle("Apps")).toBeTruthy();
    expect(screen.getByText("Apps")).toBeTruthy();
    expect(screen.queryByText("notes")).toBeNull();
  });

  it("uses the id only after a loaded catalog confirms the app is absent", () => {
    const view = renderWorkspace();
    catalog.apps = [];
    view.refresh();
    expect(screen.getByTitle("notes")).toBeTruthy();
    expect(screen.getByText("notes")).toBeTruthy();
  });
});

describe("an app that changes while its tab is open", () => {
  it("tells the page in the frame that the app changed", () => {
    renderWorkspace();
    const frame = (screen.getByTitle("Apps") as HTMLIFrameElement).contentWindow!;
    const posted = rs.spyOn(frame, "postMessage").mockImplementation(() => {});
    expect(stream.enabled).toBe(true);

    stream.onChange?.();
    expect(posted).toHaveBeenCalledWith({ type: "rome:app-changed" }, window.location.origin);
  });

  it("does not open the stream for a visitor, whom the backend refuses it", () => {
    auth.signedIn = false;
    renderWorkspace();
    expect(stream.enabled).toBe(false);
  });
});
