import { http, HttpResponse } from "msw";
import type { ApprovalStatus, ApprovalType } from "@rome/api-types/approvals";
import type { ApprovalRecord } from "@/lib/chat-types";

// Approval fixtures for the chat's approval cards, and the writes that resolve
// them.

/** An approval row as the server stores it. */
interface Approval {
  id: string;
  type: ApprovalType;
  status: ApprovalStatus;
  requestedBy: string;
  description: string;
  payload: unknown;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  executedAt: string | null;
  executionError: string | null;
}

// `type` is a closed set of lifecycles (see @rome/api-types/approvals): the
// action engine writes `action_execution`, and `outgoing_message` is an
// earlier release's record of a sent message. What is being approved lives in
// the payload and the description, exactly as it does on the server.
//
// One approval is left pending on purpose: the in-chat ApprovalCard resolves
// against it (see `approvalCardId`).
const approvals: Approval[] = [
  {
    id: "approval-1",
    type: "action_execution",
    status: "pending",
    requestedBy: "main",
    description: 'Action "send_message" requires guardian approval',
    payload: {
      actionName: "send_message",
      args: {
        person: "Ray",
        channel: "telegram",
        text: "The plumber is booked for Thursday 9am — does that still work for you?",
      },
      rootActionName: "send_message",
      rootExecutionId: "exec-4",
      sessionId: "mock-chat-4",
      channelContext: { threadId: "mock-chat-4" },
      preview: {
        kind: "sensitive_message",
        channel: "telegram",
        threadId: "dm-42",
        text: "The plumber is booked for Thursday 9am — does that still work for you?",
        reason: "Outbound message to a person outside the household",
      },
      agentName: "main",
    },
    createdAt: "2026-08-05T08:41:00.000Z",
    resolvedAt: null,
    resolvedBy: null,
    executedAt: null,
    executionError: null,
  },
  {
    id: "approval-2",
    type: "action_execution",
    status: "approved",
    requestedBy: "main",
    description: 'Action "place_order" requires guardian approval',
    payload: {
      actionName: "place_order",
      args: { vendor: "Home Supply Co.", item: "Water filters", amountUsd: 38.4 },
      rootActionName: "place_order",
      rootExecutionId: "exec-6",
    },
    createdAt: "2026-08-04T17:02:00.000Z",
    resolvedAt: "2026-08-04T17:09:00.000Z",
    resolvedBy: "mock-guardian",
    executedAt: "2026-08-04T17:09:04.000Z",
    executionError: null,
  },
  {
    // Approved, but its execution failed afterwards.
    id: "approval-3",
    type: "action_execution",
    status: "approved",
    requestedBy: "briefer",
    description: 'Action "calendar_create_event" requires guardian approval',
    payload: {
      actionName: "calendar_create_event",
      args: { calendar: "family", title: "School forms due", date: "2026-08-08" },
      rootActionName: "daily_summary",
      rootExecutionId: "exec-1",
    },
    createdAt: "2026-08-04T09:15:00.000Z",
    resolvedAt: "2026-08-04T09:16:00.000Z",
    resolvedBy: "mock-guardian",
    executedAt: null,
    executionError: "Calendar API returned 503 (upstream unavailable)",
  },
  {
    id: "approval-4",
    type: "outgoing_message",
    status: "rejected",
    requestedBy: "main",
    description: "Reply to an unknown sender",
    payload: {
      response: "Sure, what time works for you?",
      channel: "whatsapp",
      threadId: "+15550001111",
      channelUserId: "+15550001111",
    },
    createdAt: "2026-08-03T21:30:00.000Z",
    resolvedAt: "2026-08-03T21:44:00.000Z",
    resolvedBy: "mock-guardian",
    executedAt: null,
    executionError: null,
  },
  {
    id: "approval-5",
    type: "action_execution",
    status: "auto_approved",
    requestedBy: "main",
    description: 'Action "web_fetch" requires guardian approval',
    payload: {
      actionName: "web_fetch",
      args: { url: "https://example.com/pricing" },
      rootActionName: "web_fetch",
      rootExecutionId: "exec-8",
    },
    createdAt: "2026-08-03T14:12:00.000Z",
    resolvedAt: "2026-08-03T14:12:00.000Z",
    resolvedBy: "policy:read-only-web",
    executedAt: "2026-08-03T14:12:01.000Z",
    executionError: null,
  },
];

/** The approval the chat transcript's approval_card points at. */
export const approvalCardId = "approval-1";

function findApproval(id: string): Approval | undefined {
  return approvals.find((approval) => approval.id === id);
}

export const activityHandlers = [
  http.get("/api/approvals/:id", ({ params }) => {
    const approval = findApproval(String(params.id));
    if (!approval) return HttpResponse.json({ error: "Unknown approval" }, { status: 404 });
    return HttpResponse.json({
      id: approval.id,
      status: approval.status,
      executionState: approval.executionError
        ? "failed"
        : approval.executedAt
          ? "succeeded"
          : "idle",
      executionError: approval.executionError,
    } satisfies ApprovalRecord);
  }),
  http.post("/api/approvals/:id/:intent", ({ params }) => {
    const approval = findApproval(String(params.id));
    if (!approval) return HttpResponse.json({ error: "Unknown approval" }, { status: 404 });
    const intent = String(params.intent);
    if (intent !== "approve" && intent !== "reject") {
      return HttpResponse.json({ error: "Unknown intent" }, { status: 400 });
    }
    // The real route is write-once: a second resolution is a 409, and the
    // ApprovalCard treats that as success (it adopts the stored record), so a
    // fixture that silently re-resolved would hide the branch.
    if (approval.status !== "pending") {
      return HttpResponse.json({ error: "Already resolved" }, { status: 409 });
    }
    approval.status = intent === "approve" ? "approved" : "rejected";
    approval.resolvedAt = new Date().toISOString();
    approval.resolvedBy = "mock-guardian";
    if (intent === "approve" && approval.type === "action_execution")
      approval.executedAt = approval.resolvedAt;
    return HttpResponse.json({ ok: true });
  }),
];
