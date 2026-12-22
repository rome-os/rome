// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, rs } from "@rstest/core";
import type { ReactNode } from "react";
import { MemoryRouter, Outlet } from "react-router-dom";
import App from "./App";

rs.mock("./shell/AuthGate", () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
}));
rs.mock("./shell/RomeShellLayout", () => ({ RomeShellLayout: () => <Outlet /> }));
rs.mock("./pages/free/FreePage", () => ({
  default: () => <output>Main Chat</output>,
  HomeRedirect: () => null,
  MainChatRedirect: () => null,
}));
rs.mock("./pages/SettingsTabPage", () => ({ default: () => <output>General</output> }));
rs.mock("./pages/SettingsDialog", () => ({
  default: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <div>
      <button type="button" onClick={onClose}>
        Close
      </button>
      {children}
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function openSettings(userAgent: string) {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  rs.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/settings/general"]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByText("General");
}

it.each([
  "RomeiOS/1",
  "RomeAndroid/1",
])("loads the main chat in %s only once Settings closes", async (agent) => {
  await openSettings(`Mozilla/5.0 ${agent}`);
  expect(screen.queryByText("Main Chat")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(await screen.findByText("Main Chat")).toBeTruthy();
});

it("shows the main chat behind Settings in a browser", async () => {
  await openSettings("Mozilla/5.0");
  expect(screen.getByText("Main Chat")).toBeTruthy();
});
