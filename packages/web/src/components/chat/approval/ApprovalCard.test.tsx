// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApprovalRecord } from "@/lib/chat-types";
import { CHAT_RECONNECTED_EVENT, CHAT_SESSIONS_CHANGED_EVENT } from "@/lib/session-events";
import { ApprovalCard } from "./ApprovalCard";

const mockUseTabStatus = rs.hoisted(() => rs.fn());
const mockFetchApproval = rs.hoisted(() => rs.fn());
const mockResolveApproval = rs.hoisted(() => rs.fn());

rs.mock("@/hooks/use-tab-status", () => ({
  useTabStatus: mockUseTabStatus,
}));

rs.mock("@/lib/chat-api", () => ({
  fetchApproval: mockFetchApproval,
  resolveApproval: mockResolveApproval,
}));

rs.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const record = (patch: Partial<ApprovalRecord>): ApprovalRecord => ({
  id: "appr-1",
  status: "pending",
  executionState: null,
  executionError: null,
  ...patch,
});

const lastTabStatus = () => mockUseTabStatus.mock.calls.at(-1)?.[0];

function mountCard(settled: "fold" | "full" = "full") {
  return render(
    <ApprovalCard
      approvalId="appr-1"
      preview={{ kind: "generic", title: "Send email", summary: "To the team" }}
      status="pending"
      onResolved={() => {}}
      settled={settled}
    />,
  );
}

describe("ApprovalCard tab status", () => {
  beforeEach(() => {
    mockUseTabStatus.mockReset();
    mockFetchApproval.mockReset();
    mockResolveApproval.mockReset();
  });

  afterEach(cleanup);

  it("waits for the server before claiming Needs you", () => {
    mockFetchApproval.mockReturnValue(new Promise(() => {}));
    mountCard();
    expect(lastTabStatus()).toBe("idle");
  });

  it("claims Needs you while the server says the approval is pending", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "pending" }));
    mountCard();
    await waitFor(() => expect(lastTabStatus()).toBe("needs-you"));
  });

  it("claims Needs you for a card that arrives in a hidden tab", async () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      mockFetchApproval.mockResolvedValue(record({ status: "pending" }));
      mountCard();
      await waitFor(() => expect(lastTabStatus()).toBe("needs-you"));
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it("stays idle for an approval the server already resolved", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "rejected" }));
    mountCard();
    await waitFor(() => expect(screen.getByText("approvals.status.rejected")).toBeTruthy());
    expect(lastTabStatus()).toBe("idle");
  });

  it("does not count an approved action that is still running", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "approved", executionState: "running" }));
    mountCard();
    await waitFor(() => expect(screen.getByText("approvals.status.executing")).toBeTruthy());
    expect(lastTabStatus()).toBe("idle");
  });

  it("folds once decided to what it asks and how it ended, opening to the whole card", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "rejected" }));
    mountCard("fold");
    const fold = await screen.findByRole("button", { name: /Send email/ });
    expect(fold.textContent).toBe("Send emailconcierge.ask.rejected");
    expect(screen.queryByText("approvals.footer.rejectedNotice")).toBeNull();
    fold.click();
    expect(await screen.findByText("approvals.footer.rejectedNotice")).toBeTruthy();
  });

  it("folds an approval Rome turned down as its task's wait ran out to say so", async () => {
    mockFetchApproval.mockResolvedValue(
      record({ status: "rejected", resolvedBy: "rome:task-ended" }),
    );
    mountCard("fold");
    expect(await screen.findByText("concierge.ask.turnedDown")).toBeTruthy();
  });

  it("folds an approval Rome turned down as its task was stopped to say so", async () => {
    mockFetchApproval.mockResolvedValue(
      record({ status: "rejected", resolvedBy: "rome:task-stopped" }),
    );
    mountCard("fold");
    expect(await screen.findByText("concierge.ask.turnedDownStopped")).toBeTruthy();
  });

  it("releases the claim once the guardian approves", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "pending" }));
    mockResolveApproval.mockResolvedValue({ ok: true });
    mountCard();
    await waitFor(() => expect(lastTabStatus()).toBe("needs-you"));

    fireEvent.click(screen.getByText("approvals.actions.approve"));
    await waitFor(() => expect(lastTabStatus()).toBe("idle"));
  });

  it("tells the sidebar to refresh once the guardian rejects", async () => {
    mockFetchApproval.mockResolvedValue(record({ status: "pending" }));
    mockResolveApproval.mockResolvedValue({ ok: true });
    const changed = rs.fn();
    window.addEventListener(CHAT_SESSIONS_CHANGED_EVENT, changed);
    try {
      mountCard();
      await waitFor(() => expect(lastTabStatus()).toBe("needs-you"));

      fireEvent.click(screen.getByText("approvals.actions.reject"));
      await waitFor(() => expect(changed).toHaveBeenCalled());
    } finally {
      window.removeEventListener(CHAT_SESSIONS_CHANGED_EVENT, changed);
    }
  });
});

describe("ApprovalCard following its rewritten message", () => {
  beforeEach(() => {
    mockUseTabStatus.mockReset();
    mockFetchApproval.mockReset();
    mockResolveApproval.mockReset();
  });

  afterEach(() => {
    cleanup();
    rs.useRealTimers();
  });

  const card = (
    status: "pending" | "approved" | "executing" | "executed" | "failed",
    extra = {},
  ) => (
    <ApprovalCard
      approvalId="appr-1"
      preview={{ kind: "generic", title: "Send email", summary: "To the team" }}
      status={status}
      onResolved={() => {}}
      settled="full"
      {...extra}
    />
  );

  it("reads the approval once as it shows, then goes by the message and never polls", async () => {
    rs.useFakeTimers();
    mockFetchApproval.mockResolvedValue(record({ status: "pending" }));
    const view = render(card("pending"));
    await rs.advanceTimersByTimeAsync(0);
    expect(mockFetchApproval).toHaveBeenCalledTimes(1);

    view.rerender(card("executing"));
    expect(screen.getByText("approvals.status.executing")).toBeTruthy();
    view.rerender(card("failed", { executionError: "SMTP refused" }));
    expect(screen.getByText("approvals.status.failed")).toBeTruthy();
    expect(screen.getByText("SMTP refused")).toBeTruthy();

    await rs.advanceTimersByTimeAsync(120_000);
    expect(mockFetchApproval).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a card whose message says it already ended", async () => {
    render(card("executed"));
    expect(screen.getByText("approvals.status.executed")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockFetchApproval).not.toHaveBeenCalled();
  });

  it("keeps the rewritten message over an older answer that comes after it", async () => {
    let answer: (value: ApprovalRecord) => void = () => {};
    mockFetchApproval.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const view = render(card("pending"));
    view.rerender(card("executed"));
    answer(record({ status: "pending" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.getByText("approvals.status.executed")).toBeTruthy();
    expect(lastTabStatus()).toBe("idle");
  });

  it("reads why a failed card failed, which its message never says", async () => {
    mockFetchApproval.mockResolvedValue(
      record({ status: "approved", executionState: "failed", executionError: "SMTP refused" }),
    );
    render(card("failed"));
    expect(await screen.findByText("SMTP refused")).toBeTruthy();
    expect(mockFetchApproval).toHaveBeenCalledTimes(1);
  });

  it("tries a failed read again, then stops once one answers", async () => {
    rs.useFakeTimers();
    mockFetchApproval
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(record({ status: "rejected" }));
    render(card("pending"));
    await rs.advanceTimersByTimeAsync(0);
    expect(mockFetchApproval).toHaveBeenCalledTimes(1);
    await rs.advanceTimersByTimeAsync(3_000);
    await rs.advanceTimersByTimeAsync(0);
    expect(mockFetchApproval).toHaveBeenCalledTimes(2);
    expect(screen.getByText("approvals.status.rejected")).toBeTruthy();
    await rs.advanceTimersByTimeAsync(120_000);
    expect(mockFetchApproval).toHaveBeenCalledTimes(2);
  });

  it("reads again when the chat's live events come back, as it may sit on an older page", async () => {
    mockFetchApproval.mockResolvedValueOnce(record({ status: "pending" }));
    render(card("pending"));
    await waitFor(() => expect(mockFetchApproval).toHaveBeenCalledTimes(1));
    mockFetchApproval.mockResolvedValueOnce(record({ status: "rejected" }));
    window.dispatchEvent(new CustomEvent(CHAT_RECONNECTED_EVENT));
    expect(await screen.findByText("approvals.status.rejected")).toBeTruthy();
    // Ended now: a later return asks nothing.
    window.dispatchEvent(new CustomEvent(CHAT_RECONNECTED_EVENT));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockFetchApproval).toHaveBeenCalledTimes(2);
  });
});
