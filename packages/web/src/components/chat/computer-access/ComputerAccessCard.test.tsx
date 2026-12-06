// @rstest-environment jsdom
import type { ComputerAccessPart } from "@rome/api-types/chat";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ComputerAccessCard, ComputerAccessHiddenCard } from "./ComputerAccessCard";
import { parseEntries } from "../entries/parse-entries";

const cancel = rs.hoisted(() => rs.fn());
rs.mock("@/lib/chat-api", () => ({ cancelComputerAccess: cancel }));
rs.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const pending = {
  type: "computer_access",
  deviceId: "mac",
  requestId: "request",
  status: "pending_consent",
} satisfies ComputerAccessPart;
const card = (part: Partial<ComputerAccessPart> = {}) => (
  <ComputerAccessCard part={{ ...pending, ...part }} sessionId="chat-1" messageId="card-1" />
);

afterEach(() => {
  cleanup();
  cancel.mockReset();
});

describe("ComputerAccessCard", () => {
  it("shows the prompt first, then moves to System Settings and collapses on the same card", () => {
    const { rerender } = render(card());
    const region = screen.getByRole("region", { name: "title" });
    expect(screen.getByRole("list")).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0].getAttribute("aria-current")).toBe("step");
    expect(items[1].getAttribute("aria-current")).toBeNull();
    expect(screen.getByText("prompt")).toBeTruthy();
    expect(screen.getByText("permissions.both")).toBeTruthy();
    expect(screen.getByText("continue")).toBeTruthy();

    rerender(
      card({ status: "needs_system_permission", missing: ["accessibility"], guideOpened: true }),
    );
    expect(screen.getByRole("region")).toBe(region);
    const nextItems = screen.getAllByRole("listitem");
    expect(nextItems[0].getAttribute("aria-current")).toBeNull();
    expect(nextItems[0].querySelector(".bg-success-bg")).toBeTruthy();
    expect(nextItems[1].getAttribute("aria-current")).toBe("step");
    expect(within(nextItems[1]).getByText("permissions.accessibility")).toBeTruthy();
    expect(screen.getByText("guide")).toBeTruthy();
    expect(screen.getByRole("button", { name: "cancel" })).toBeTruthy();

    rerender(card({ status: "authorized" }));
    expect(screen.getByRole("region")).toBe(region);
    expect(screen.getByRole("status").textContent).toBe("outcomes.authorized");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names Screen Recording alone and gives the local setup fallback if the guide did not open", () => {
    render(
      card({
        status: "needs_system_permission",
        missing: ["screen_recording"],
        guideOpened: false,
      }),
    );
    expect(within(screen.getByRole("list")).getByText("permissions.screen_recording")).toBeTruthy();
    expect(screen.getByText("guideFallback")).toBeTruthy();
    expect(screen.queryByText("guide")).toBeNull();
  });

  it("announces progress and outcomes through the same live region", () => {
    const { rerender } = render(card());
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("consent");

    rerender(card({ status: "deadline_passed" }));
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("outcomes.deadline_passed");
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();

    rerender(card({ status: "needs_system_permission" }));
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("permissions.both");
    expect(screen.getByRole("button", { name: "cancel" })).toBeTruthy();
  });

  it.each([
    "consent_denied",
    "consent_expired",
    "permissions_expired",
    "cancelled",
    "not_found",
    "deadline_passed",
  ] as const)("shows the %s outcome without controls", (status) => {
    render(card({ status }));
    expect(screen.getByRole("status").textContent).toBe(`outcomes.${status}`);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("posts Cancel once while in flight and displays a localized failure", async () => {
    const { promise, reject } = Promise.withResolvers<void>();
    cancel.mockReturnValue(promise);
    render(card());
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "cancel" });
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith("chat-1", "card-1", "cancelError");

    reject(new Error("Could not reach this Mac"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("cancelError"));
    expect(button.disabled).toBe(false);
  });

  it("shows a reader outside the asking chat that Rome asked, with no status or cancel", () => {
    const [part] = parseEntries(JSON.stringify([{ type: "computer_access", hidden: true }]));
    expect(part).toEqual({ type: "computer_access", hidden: true });
    render(<ComputerAccessHiddenCard />);
    expect(screen.getByText("hidden")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
