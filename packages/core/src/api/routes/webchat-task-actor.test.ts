import { describe, expect, it, rs } from "@rstest/core";
import type { InputStatusEvent } from "@rome-os/app-runtime";
import { TEST_TURN } from "../../test/tool-calls.js";
import { romeToolPorts } from "../../core/rome-tool-ports.js";
import type { SessionToolContext } from "../../core/session-tools.js";
import type { ApiDeps } from "../deps.js";
import { createWebchatRuntime } from "./webchat.js";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import { claimTaskInputActor, withTaskInputActor } from "../../webchat/task-input-actor.js";

const guardian: SessionActor = { kind: "guardian", userId: "synthetic-seat", via: "cookie" };
const visitor: SessionActor = { kind: "visitor", accountId: "v", email: "v@example.invalid" };
const speaker = { platform: "webchat", id: "core:concierge" };
const body = { text: "inspect metadata, not a data request" };

function harness(
  owner = "guardian",
  stamp = rs.fn((_inputId: string, _snapshot?: ReadonlyMap<string, string>) => {}),
  snapshot: () => ReadonlyMap<string, string> = () => new Map(),
) {
  let active = true;
  const inputs = new Map<string, { inputState: InputStatusEvent["state"]; turnId?: string }>();
  const rows = new Map([
    [
      "source",
      {
        id: "source",
        name: "Concierge",
        type: "webchat",
        agentName: "core:concierge",
        ownerKey: owner,
        archivedAt: null,
        parentSessionId: null,
      },
    ],
    [
      "target",
      {
        id: "target",
        name: "Task",
        type: "webchat",
        agentName: "core:main",
        triggerKind: "concierge",
        ownerKey: owner,
        archivedAt: null,
        parentSessionId: null,
      },
    ],
  ]);
  // Keep the fake receipt queued so this boundary test never runs a model or an output drain.
  const submit = rs.fn((_input: unknown, _options: unknown) => ({
    turnId: "task-turn",
    landed: "queued",
    turn: new Promise(() => {}),
  }));
  const release = rs.fn();
  const session = {
    sessionId: "agent-session",
    key: { agentName: "core:main", channelThreadKey: "webchat:target" },
    submit,
    release,
  };
  const open = rs.fn(async () => session);
  const updateUserInput = rs.fn(async (_chat: string, status: InputStatusEvent) => {
    if (inputs.has(status.inputId)) {
      inputs.set(status.inputId, {
        inputState: status.state,
        ...(status.turnId ? { turnId: status.turnId } : {}),
      });
    }
  });
  const failQueuedUserInput = rs.fn(async (_chat: string, inputId: string) => {
    if (inputs.get(inputId)?.inputState === "queued") {
      inputs.set(inputId, { ...inputs.get(inputId)!, inputState: "failed" });
    }
  });
  const repo = {
    onMessageInserted: () => () => {},
    getSession: async (id: string) => rows.get(id) ?? null,
    askingDeviceOf: rs.fn(async (_id: string): Promise<string | null> => null),
    getMessages: async () => [],
    getMessageCount: async () => 1,
    getProjectRecordByPath: async () => ({
      id: "default",
      name: "default",
      path: "default",
      archivedAt: null,
    }),
    recordSessionInChat: async () => null,
    recordUserInput: rs.fn(async (id: string, _chat: string, _content: string, _actor: unknown) => {
      inputs.set(id, { inputState: "queued" });
      return true;
    }),
    getUserInput: async (_chat: string, id: string) => inputs.get(id) ?? null,
    updateUserInput,
    failQueuedUserInput,
  };
  const agent = {
    name: "core:concierge",
    localName: "concierge",
    ownerType: "core",
    ownerId: "core",
    definition: {
      policy: {},
      systemPromptPrefix: "",
      tools: [],
      actions: [],
      permissionMode: "default",
    },
  };
  const deps = {
    webchatRepo: repo,
    voidAccountCodesIn: async () => undefined,
    appCatalog: { get: () => undefined },
    agentLoader: { find: () => agent, list: () => [agent] },
    agentTurnStreamRegistry: { onSessionChange: () => () => {}, listBySession: () => [] },
    agentSessionManager: { open },
    skillCatalog: { find: () => undefined, list: () => [] },
    settingsRepo: { get: async () => undefined },
    // The guardian's seat and visitor profiles, read to name who wrote a
    // message: none here.
    db: {
      select: () => ({ from: () => ({ limit: async () => [], where: async () => [] }) }),
    },
    guardianPerson: async () => null,
    sessionOpeningFor: () => ({}),
    stopMarks: { stamp, snapshot },
    concierge: {
      deps: {
        tasks: {
          repo: {
            findBySession: async () => ({ id: "task" }),
            getWithChat: async () => ({ conciergeChat: { id: "source" } }),
          },
        },
      },
    },
  } as unknown as ApiDeps;
  const built = createWebchatRuntime(deps);
  return {
    ...built,
    rows,
    inputs,
    repo,
    submit,
    release,
    open,
    updateUserInput,
    failQueuedUserInput,
    revoke: () => {
      active = false;
    },
    send: (actor = guardian, sentBody = body) =>
      withTaskInputActor(
        {
          agentName: "core:concierge",
          chatId: "source",
          turnId: "source-turn",
          initiatedBy: "user",
          actor,
          isCurrent: () => active,
        },
        "target",
        sentBody,
        () => built.runtime.post("target", sentBody, speaker),
      ),
  };
}

describe("webchat task actor admission without a database or provider", () => {
  it("stamps no stop mark on a Concierge task input, so it cannot lift a Stop on a Mac", async () => {
    const stamp = rs.fn((_inputId: string) => {});
    const s = harness("guardian", stamp);
    expect(await s.send()).toMatchObject({ ok: true });
    expect(stamp).not.toHaveBeenCalled();
  });

  it("stamps no stop mark on a loopback guardian send, such as the agent's own shell", async () => {
    const stamp = rs.fn((_inputId: string) => {});
    const s = harness("guardian", stamp);
    const loopback: SessionActor = { kind: "guardian", userId: "synthetic-seat", via: "loopback" };
    const sent = await runWithSessionActor(loopback, () =>
      s.routes.request("/chat/sessions/target/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(sent.status).toBeLessThan(300);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("stamps a message with the marks Core held when it arrived, not a Stop that came while it was saved", async () => {
    const stamp = rs.fn((_inputId: string, _snapshot?: ReadonlyMap<string, string>) => {});
    let held: ReadonlyMap<string, string> = new Map([["mac", "before-stop"]]);
    const s = harness("guardian", stamp, () => held);
    // The Stop reaches Core while the message is being recorded.
    s.repo.recordUserInput.mockImplementationOnce(async (id: string) => {
      held = new Map([["mac", "after-stop"]]);
      s.inputs.set(id, { inputState: "queued" });
      return true;
    });
    const sent = await runWithSessionActor(guardian, () =>
      s.routes.request("/chat/sessions/target/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(sent.status).toBeLessThan(300);
    expect(stamp.mock.calls[0][1]?.get("mac")).toBe("before-stop");
  });

  it("stamps the guardian's own signed-in send", async () => {
    const stamp = rs.fn((_inputId: string) => {});
    const s = harness("guardian", stamp);
    const sent = await runWithSessionActor(guardian, () =>
      s.routes.request("/chat/sessions/target/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(sent.status).toBeLessThan(300);
    expect(stamp).toHaveBeenCalledTimes(1);
  });

  it("hands the verified guardian through the actual post route to submit", async () => {
    const s = harness();
    expect(await s.send()).toMatchObject({ ok: true });
    expect(s.submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: guardian }),
    );
    expect(s.repo.recordUserInput).toHaveBeenCalledWith(
      expect.anything(),
      "target",
      expect.anything(),
      guardian,
      speaker,
      undefined,
    );
  });

  it.each([
    "user",
    "system",
  ] as const)("preserves the %s origin on a Concierge handoff to a task chat", async (origin) => {
    const s = harness();
    let context!: SessionToolContext;
    const ports = romeToolPorts({
      actionRegistry: {} as never,
      actionEngine: {} as never,
      sessionTools: async (value) => {
        context = value;
        return [];
      },
    });
    await ports.sessionTools.forTurn(
      {
        ...TEST_TURN,
        agentName: "core:concierge",
        turnId: () => "source-turn",
        live: () => true,
        threadContext: () => ({ channel: "webchat", threadId: "source", threadType: "private" }),
        actor: () => guardian,
        source: () =>
          origin === "system" ? { kind: origin, routineId: "source-wait" } : { kind: origin },
      },
      true,
    );
    const send = context.captureTaskInput!();
    expect(await send("target", body, () => s.runtime.post("target", body, speaker))).toMatchObject(
      { ok: true },
    );
    expect(s.submit.mock.calls[0][1]).toMatchObject({ actor: guardian, initiatedBy: origin });
    expect(s.submit.mock.calls[0][1]).not.toHaveProperty("resumeRoutineId");
  });

  it("keeps the task's asking device while admitting its verified actor", async () => {
    const s = harness();
    s.repo.askingDeviceOf.mockResolvedValue("synthetic-device");
    expect(await s.send()).toMatchObject({ ok: true });
    expect(s.submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        actor: guardian,
        threadContext: expect.objectContaining({ askingDeviceId: "synthetic-device" }),
      }),
    );
  });

  it("preserves a visitor through the route, even with an unrelated guardian ambient scope", async () => {
    const s = harness("visitor:v");
    expect(await runWithSessionActor(guardian, () => s.send(visitor))).toMatchObject({ ok: true });
    expect(s.submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: visitor }),
    );
  });

  it("does not use model-supplied actor or taskActor fields without a handoff", async () => {
    const s = harness();
    expect(
      await s.runtime.post(
        "target",
        { ...body, actor: guardian, taskActor: guardian } as typeof body,
        speaker,
      ),
    ).toMatchObject({ ok: true });
    expect(s.submit.mock.calls[0]![1]).not.toHaveProperty("actor");
  });

  it("reports a refused admission after Stop rather than claiming delivery", async () => {
    const s = harness();
    s.open.mockImplementation(async () => {
      s.revoke();
      return {
        sessionId: "agent-session",
        key: { agentName: "core:main", channelThreadKey: "webchat:target" },
        submit: s.submit,
        release: s.release,
      };
    });
    expect(await s.send()).toMatchObject({ ok: false });
    expect(s.submit).not.toHaveBeenCalled();
    expect(s.release).toHaveBeenCalledTimes(1);
    expect(s.updateUserInput).toHaveBeenCalledWith(
      "target",
      expect.objectContaining({ state: "failed" }),
    );
  });

  it("reports lease expiry during a cold open without submitting or claiming success", async () => {
    const s = harness();
    const now = Date.now();
    const clock = rs.spyOn(Date, "now").mockReturnValue(now);
    s.open.mockImplementation(async () => {
      clock.mockReturnValue(now + 30_001);
      return {
        sessionId: "agent-session",
        key: { agentName: "core:main", channelThreadKey: "webchat:target" },
        submit: s.submit,
        release: s.release,
      };
    });
    try {
      expect(await s.send()).toMatchObject({ ok: false });
      expect(s.submit).not.toHaveBeenCalled();
      expect(s.release).toHaveBeenCalledTimes(1);
      expect(s.updateUserInput).toHaveBeenCalledWith(
        "target",
        expect.objectContaining({ state: "failed" }),
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("rechecks the task chat after the model session opens", async () => {
    const s = harness();
    s.open.mockImplementation(async () => {
      Object.assign(s.rows.get("target")!, { archivedAt: new Date() });
      return {
        sessionId: "agent-session",
        key: { agentName: "core:main", channelThreadKey: "webchat:target" },
        submit: s.submit,
        release: s.release,
      };
    });
    expect(await s.send()).toMatchObject({ ok: false });
    expect(s.submit).not.toHaveBeenCalled();
    expect(s.updateUserInput).toHaveBeenCalledWith(
      "target",
      expect.objectContaining({ state: "failed" }),
    );
  });

  it("marks a recorded attributed input failed after a generic open error, without resending", async () => {
    const s = harness();
    s.open.mockRejectedValue(new Error("synthetic setup failure"));
    expect(await s.send()).toMatchObject({ ok: false });
    expect([...s.inputs.values()]).toEqual([{ inputState: "failed" }]);
    expect(s.failQueuedUserInput).toHaveBeenCalledTimes(1);
    expect(s.updateUserInput).not.toHaveBeenCalled();
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(s.repo.recordUserInput).toHaveBeenCalledTimes(1);
    expect(s.submit).not.toHaveBeenCalled();
  });

  it("preserves ordinary unattributed delivery's recorded state on the same open error", async () => {
    const s = harness();
    s.open.mockRejectedValue(new Error("synthetic setup failure"));
    expect(await s.runtime.post("target", body, speaker)).toMatchObject({ ok: true });
    expect([...s.inputs.values()]).toEqual([{ inputState: "queued" }]);
    expect(s.updateUserInput).not.toHaveBeenCalled();
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(s.submit).not.toHaveBeenCalled();
  });

  it("does not invent a failed record for a refusal before input recording", async () => {
    const s = harness();
    expect(await s.send(guardian, { text: " " })).toMatchObject({ ok: false });
    expect(s.inputs.size).toBe(0);
    expect(s.updateUserInput).not.toHaveBeenCalled();
    expect(s.open).not.toHaveBeenCalled();
    expect(s.submit).not.toHaveBeenCalled();
  });

  for (const state of ["submitted", "accepted", "consumed", "unknown", "failed"] as const) {
    it(`does not overwrite a recorded ${state} input on an open error`, async () => {
      const s = harness();
      s.open.mockImplementation(async () => {
        const id = [...s.inputs.keys()][0]!;
        s.inputs.set(id, { inputState: state, turnId: "existing-turn" });
        throw new Error("synthetic setup failure");
      });
      expect(await s.send()).toMatchObject({ ok: false });
      expect([...s.inputs.values()]).toEqual([{ inputState: state, turnId: "existing-turn" }]);
      expect(s.updateUserInput).not.toHaveBeenCalled();
      expect(s.open).toHaveBeenCalledTimes(1);
      expect(s.submit).not.toHaveBeenCalled();
    });
  }

  it("opens the receiving model outside the spent handoff's async scope", async () => {
    const s = harness();
    s.open.mockImplementation(async () => {
      expect(claimTaskInputActor("target", body, speaker)).toBeUndefined();
      return {
        sessionId: "agent-session",
        key: { agentName: "core:main", channelThreadKey: "webchat:target" },
        submit: s.submit,
        release: s.release,
      };
    });
    expect(await s.send()).toMatchObject({ ok: true });
    expect(s.submit).toHaveBeenCalledTimes(1);
  });

  it("keeps direct guardian admission unchanged", async () => {
    const s = harness();
    const response = await runWithSessionActor(guardian, () =>
      s.routes.request("/chat/sessions/target/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    expect(s.submit.mock.calls[0][1]).toMatchObject({ initiatedBy: "user" });
    expect(s.submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: guardian }),
    );
  });

  it("ignores a forged actor in an external HTTP body", async () => {
    const s = harness("visitor:v");
    const response = await runWithSessionActor(visitor, () =>
      s.routes.request("/chat/sessions/target/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, actor: guardian, taskActor: guardian, sender: guardian }),
      }),
    );
    expect(response.status).toBe(200);
    expect(s.submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: visitor }),
    );
  });
});
