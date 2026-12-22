// The owner's side of the dashboard API, as the eval plays it: the same
// routes the web and iOS apps call. docs/concierge-eval.md

import { createHmac, randomUUID } from "node:crypto";

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** A `rome_session` cookie for `userId`, signed as the backend signs one. */
export function sessionCookie(userId: string, secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ userId, iat: now, exp: now + 7 * 24 * 3600 }));
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `rome_session=${head}.${body}.${sig}`;
}

export interface Part {
  type: string;
  [field: string]: unknown;
}

export interface ChatMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
  sender?: { kind?: string };
  /** The reaction on the message, when it has one. */
  reaction?: string;
}

export interface TaskCard {
  kind: "question" | "approval" | "unavailable";
  id?: string;
  messageId?: string;
  render?: { props?: { questions?: Question[] } };
  expired?: boolean;
  outcome?: unknown;
}

export interface Question {
  question: string;
  type: "single" | "multi" | "text";
  options?: string[];
}

export interface TaskDto {
  id: string;
  title: string;
  status: "needs_you" | "active" | "later" | "ended";
  endReason: "done" | "failed" | "stopped" | "no_response" | null;
  chat?: { id: string } | null;
}

/** A wake-up pending in a chat: `at` is epoch ms, null for an event wait with no deadline. */
export interface PendingCheck {
  id: string;
  name: string;
  at: number | null;
  taskId: string | null;
  waitingFor: string | null;
  recurring?: true;
  oneOff?: boolean;
  createdAt?: number;
}

class TransientError extends Error {}

export class Api {
  private readonly cookie: string;

  constructor(
    readonly baseUrl: string,
    userId: string,
    secret: string,
  ) {
    this.cookie = sessionCookie(userId, secret);
  }

  /**
   * A read, or a call safe to repeat, retries a gateway error, a locked
   * database or a dropped connection a few times: the dev stack answers so
   * now and then while it is busy.
   */
  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    idempotent = false,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once<T>(method, path, body);
      } catch (error) {
        const transient = error instanceof TransientError || error instanceof TypeError;
        if (!(method === "GET" || idempotent) || !transient || attempt >= 6) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }

  private async once<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        cookie: this.cookie,
        // Approvals take a mutation only from the dashboard's own origin.
        "sec-fetch-site": "same-origin",
        origin: this.baseUrl,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const message = `${method} ${path}: ${res.status} ${text.slice(0, 300)}`;
      const locked = res.status === 500 && text.includes("database is locked");
      throw res.status >= 502 || locked ? new TransientError(message) : new Error(message);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /** The guardian's name, as onboarding saved it, or null when they gave none. */
  async ownerName(): Promise<string | null> {
    const me = await this.call<{ displayName?: string | null }>("GET", "/api/auth/me");
    return me?.displayName?.trim() || null;
  }

  /** Who the cookie signs in as: the guardian, or the call fails. */
  async checkGuardian(): Promise<void> {
    await this.call("GET", "/api/concierge/session");
  }

  async timezone(): Promise<string> {
    const settings = await this.call<{ guardianTimezone?: string }>("GET", "/api/settings");
    return settings.guardianTimezone || "UTC";
  }

  /** The checks pending in a chat, the soonest first, as its check list shows them. */
  async checks(chatId: string): Promise<PendingCheck[]> {
    const { checks } = await this.call<{ checks: PendingCheck[] }>(
      "GET",
      `/api/chat/sessions/${encodeURIComponent(chatId)}/checks`,
    );
    return checks;
  }

  private async routineRows() {
    const rows = await this.call<
      {
        id: string;
        actionName: string;
        enabled: boolean;
        lastFiredAt: string | null;
        args?: { threadId?: string };
        trigger: { type: string; date?: string; rrule?: string };
        lastRun: { status: string } | null;
      }[]
    >("GET", "/api/routines");
    return rows;
  }

  async chatRoutines(chatId: string) {
    const rows = await this.routineRows();
    return rows.filter(
      (r) => r.actionName === "system:resume_session" && r.args?.threadId === chatId,
    );
  }

  /** A repeating defer has no recurring flag in the chat list. Only a dated schedule runs once. */
  async observeChecks(chatId: string, originalId?: string) {
    const pending = await this.checks(chatId);
    const rows = await this.routineRows();
    const checks = pending.map((c) => {
      const trigger = rows.find((r) => r.id === c.id)?.trigger;
      return { ...c, oneOff: trigger?.type === "schedule" && !!trigger.date && !trigger.rrule };
    });
    return { checks, originalDeleted: !!originalId && !rows.some((r) => r.id === originalId) };
  }

  async checkRunStatus(checkId: string): Promise<string | undefined> {
    const runs = await this.call<{ status: string }[]>(
      "GET",
      "/api/routines/" + encodeURIComponent(checkId) + "/runs?limit=1",
    );
    return runs[0]?.status;
  }

  async stopTask(chatId: string, taskId: string): Promise<void> {
    await this.call(
      "POST",
      "/api/chats/" + encodeURIComponent(chatId) + "/tasks/" + encodeURIComponent(taskId) + "/stop",
    );
  }

  /** Cancels a pending check, as its row in the chat's check list does. */
  async cancelCheck(chatId: string, checkId: string): Promise<void> {
    await this.call(
      "DELETE",
      `/api/chat/sessions/${encodeURIComponent(chatId)}/checks/${encodeURIComponent(checkId)}`,
    );
  }

  /** Pushes one batch of personal data, as the iOS app does (docs/personal-data.md#ingest). */
  ingestPersonalData(envelope: unknown): Promise<{ status: string; rejected?: unknown[] }> {
    // A batch id the store already took answers the same again, so a retry is safe.
    return this.call("POST", "/api/personal-data/ingest", envelope, true);
  }

  createTopicChat(name: string): Promise<{ id: string; name: string }> {
    return this.call("POST", "/api/concierge/chats", { name });
  }

  /** The signed-in person's main Concierge chat. */
  async mainChat(): Promise<{ id: string; name: string }> {
    const { chats } = await this.call<{ chats: { id: string; name: string; main?: boolean }[] }>(
      "GET",
      "/api/concierge/chats",
    );
    const main = chats.find((chat) => chat.main);
    if (!main) throw new Error("No main Concierge chat");
    return main;
  }

  /** Starts a plain dashboard chat on the main agent, as the dashboard's New chat does. */
  createChat(
    name: string,
    largeModelSelection?: string,
    projectPath?: string,
  ): Promise<{ id: string }> {
    return this.call("POST", "/api/chat/sessions", {
      name,
      ...(largeModelSelection ? { largeModelSelection } : {}),
      ...(projectPath ? { projectPath } : {}),
    });
  }

  /** Sets a topic chat's working folders, as its Settings dialog does. */
  setWorkingFolders(
    chatId: string,
    workingFolders: { kind: "project"; path: string }[],
  ): Promise<unknown> {
    return this.call("PATCH", `/api/concierge/chats/${encodeURIComponent(chatId)}/settings`, {
      workingFolders,
    });
  }

  /** Makes a project; answers its name and its folder inside the stack. */
  createProject(name: string): Promise<{ name: string; path: string }> {
    return this.call("POST", "/api/chat/projects", { name });
  }

  /** A chat's header: the model and effort its session last ran at, and the task it is. */
  session(chatId: string): Promise<{
    id: string;
    model: string | null;
    reasoningEffort: string | null;
    taskOf?: { conciergeChatId: string };
  }> {
    return this.call("GET", `/api/chat/sessions/${encodeURIComponent(chatId)}`);
  }

  /** Sends the owner's message and answers its id. */
  async send(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    reasoningEffort?: string,
  ): Promise<string> {
    const inputId = randomUUID();
    // A send with the same input id answers the turn it already started, so
    // it is safe to send again.
    await this.call(
      "POST",
      `/api/chat/sessions/${encodeURIComponent(chatId)}/turns`,
      {
        text,
        inputId,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      },
      true,
    );
    return inputId;
  }

  /** Picks the chat's model, as the composer's model menu does. */
  setModel(chatId: string, largeModelSelection: string): Promise<unknown> {
    return this.call(
      "PATCH",
      `/api/chat/sessions/${encodeURIComponent(chatId)}/model`,
      { largeModelSelection },
      true,
    );
  }

  messages(chatId: string): Promise<ChatMessage[]> {
    return this.call("GET", `/api/chat/sessions/${encodeURIComponent(chatId)}/messages`);
  }

  /** Turns running or queued in a chat; empty when it is quiet. */
  turns(chatId: string): Promise<unknown[]> {
    return this.call("GET", `/api/chat/sessions/${encodeURIComponent(chatId)}/turns`);
  }

  /** The chat's Tasks panel rows, ended ones included. */
  async tasks(chatId: string): Promise<TaskDto[]> {
    const panel = await this.call<{ groups: { items: { kind: string; task?: TaskDto }[] }[] }>(
      "GET",
      `/api/chats/${encodeURIComponent(chatId)}/tasks`,
    );
    return panel.groups.flatMap((g) => g.items.flatMap((i) => (i.task ? [i.task] : [])));
  }

  /** Answers a question card the way its form sends: one entry per question. */
  answerCard(
    widgetMessageId: string,
    answers: { values: string[]; text: string }[],
  ): Promise<unknown> {
    return this.call("POST", `/api/chat/widgets/${encodeURIComponent(widgetMessageId)}/events`, {
      name: "send",
      context: { answers },
    });
  }

  decideApproval(approvalId: string, decision: "approve" | "reject"): Promise<unknown> {
    return this.call("POST", `/api/approvals/${encodeURIComponent(approvalId)}/${decision}`, {});
  }
}

export function partsOf(message: ChatMessage): Part[] {
  try {
    const parsed = JSON.parse(message.content) as unknown;
    return Array.isArray(parsed) ? (parsed as Part[]) : [];
  } catch {
    return [];
  }
}
