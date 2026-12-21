import { describe, expect, it, rs } from "@rstest/core";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { SlackApiError } from "../slack/slack.js";
import { depositSignature, SLACK_SIGNATURE_HEADER } from "./deposit.js";
import type { SlackAppCloud, SlackAppWorkspace } from "./rome-cloud.js";
import { SlackAppRefused } from "./rome-cloud.js";
import { ROME_CLOUD_UNAVAILABLE, type SlackAppWebApi } from "./web-api.js";
import type { SetupForm, SetupInteraction, SetupView } from "../../setup/types.js";
import type { MailboxDelivery, MailboxRead, RuntimeKit } from "../../types.js";
import {
  KEY_RETRY_MS,
  makeSlackAppDescriptor,
  makeSlackAppSetup,
  REAPPROVE_FOR_GATEWAY,
  type SlackAppDescriptorDeps,
  slackAppAccountId,
} from "./descriptor.js";

const DEPOSIT_URL = "https://ingest.test/h/mbx.sig";
const INSTALL_URL = "https://slack.com/oauth/v2/authorize?state=s";

const WORKSPACE: SlackAppWorkspace = {
  teamId: "T_A",
  teamName: "Acme",
  botUserId: "U_BOT",
  installerUserId: "U_GUARDIAN",
  boundAt: 2_000,
};

const ctx = {
  step: <T>(_label: string, fn: (signal: AbortSignal) => Promise<T>) =>
    fn(new AbortController().signal),
  signal: new AbortController().signal,
};

/** The Worker and Rome Cloud: `held` is what the Worker holds for this Rome,
 *  listed in turn by each call to `workspaces`, the last one from then on. */
function cloud(
  overrides: Partial<SlackAppCloud> = {},
  held: SlackAppWorkspace[][] = [[], [WORKSPACE]],
): SlackAppCloud {
  let listed = 0;
  return {
    connect: rs.fn(async () => ({ depositKey: "key-1", workspaces: held[0] ?? [] })),
    disconnect: rs.fn(async () => {}),
    workspaces: rs.fn(async () => held[Math.min(listed++, held.length - 1)] ?? []),
    installUrl: rs.fn(async () => INSTALL_URL),
    accountLinkUrl: rs.fn(async () => "https://slack.com/openid/connect/authorize"),
    ...overrides,
  };
}

function interaction() {
  const prompts: SetupForm[] = [];
  const redirects: string[] = [];
  const shown: SetupView[] = [];
  const interact: SetupInteraction = {
    prompt: async (form) => {
      prompts.push(form);
      return {};
    },
    show: (view) => {
      shown.push(view);
    },
    redirect: async (url) => {
      redirects.push(url);
      return {};
    },
  };
  return { interact, prompts, redirects, shown };
}

const fast = { pollMs: 1, limitMs: 1_000 };

function setup(c: SlackAppCloud, depositUrl: string | null = DEPOSIT_URL) {
  return makeSlackAppSetup({ cloud: c, depositUrl: async () => depositUrl, approval: fast });
}

function fakeApi(overrides: Partial<SlackAppWebApi> = {}): SlackAppWebApi {
  return {
    postMessage: async () => ({ ts: "3.0" }),
    openDirectMessage: async () => "D1",
    userName: async () => ({}),
    conversationHistory: async () => ({ messages: [], hasMore: false }),
    conversationReplies: async () => ({ messages: [] }),
    memberChannels: async () => ({ channels: [] }),
    addReaction: async () => {},
    removeReaction: async () => {},
    postEphemeral: async () => {},
    ...overrides,
  };
}

function descriptor(overrides: Partial<SlackAppDescriptorDeps> = {}) {
  return makeSlackAppDescriptor({
    api: fakeApi(),
    cloud: cloud({}, [[WORKSPACE]]),
    depositUrl: async () => DEPOSIT_URL,
    approval: fast,
    ...overrides,
  });
}

const MATERIAL = { teamId: "T_A", botUserId: "U_BOT", depositKey: "key-1" };

function kit(overrides: Partial<RuntimeKit> = {}, kept: Record<string, string> | null = null) {
  const persisted: Record<string, string>[] = [];
  let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | null = null;
  const built: RuntimeKit = {
    connectionId: "c1",
    privateState: {
      load: async () => kept,
      save: async (state) => {
        persisted.push(state);
      },
    },
    registerMailboxReader: (read) => {
      reader = read;
      return () => {
        reader = null;
      };
    },
    registerIngress: () => () => {},
    ...overrides,
  };
  return { kit: built, persisted, reader: () => reader };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("connecting Rome's Slack app (R1)", () => {
  it("asks for Slack's link in the name of the person who started the setup", async () => {
    const c = cloud();
    await setup(c)(interaction().interact, { ...ctx, startedBy: "acct-member" });
    expect(c.installUrl).toHaveBeenCalledWith(expect.anything(), "acct-member");
  });

  it("goes from Connect through Slack's approve screen to a grant with no form and no Slack token", async () => {
    const c = cloud();
    const { interact, prompts, shown } = interaction();
    const grant = await setup(c)(interact, ctx);

    expect(prompts).toHaveLength(0);
    expect(c.connect).toHaveBeenCalledWith(DEPOSIT_URL, expect.anything());
    expect(shown.at(-1)?.links).toEqual([{ label: "Open Slack", url: INSTALL_URL }]);
    expect(grant.profile).toEqual({
      teamId: "T_A",
      workspaceName: "Acme",
      botUserId: "U_BOT",
      installerUserId: "U_GUARDIAN",
    });
    expect(grant.credential.material).toEqual({
      teamId: "T_A",
      botUserId: "U_BOT",
      depositKey: "key-1",
    });
    // The member who approved connected the app, but their account is not the
    // bot's, so it is not the guardian's until they send an account code.
    expect(grant.connectedBy).toEqual({ id: "T_A/U_GUARDIAN" });
    expect(slackAppAccountId(grant.profile ?? {})).toBe("T_A/U_BOT");
  });

  it("takes a workspace approved again, which the Worker binds anew", async () => {
    const before = { ...WORKSPACE, boundAt: 1_000 };
    const grant = await setup(cloud({}, [[before], [before], [WORKSPACE]]))(
      interaction().interact,
      ctx,
    );
    expect(grant.profile?.teamId).toBe("T_A");
  });

  it("names the account the way the Slack bot kind does", () => {
    const d = descriptor();
    expect(d.link).toBe("own_account");
    expect(d.severalAccounts).toBeUndefined();
    expect(d.accountIdOf?.({ teamId: "T_A", botUserId: "U_BOT" })).toBe("T_A/U_BOT");
  });

  it("tells the guardian when Slack was not approved in time", async () => {
    await expect(
      makeSlackAppSetup({
        cloud: cloud({}, [[]]),
        depositUrl: async () => DEPOSIT_URL,
        approval: { pollMs: 1, limitMs: 5 },
      })(interaction().interact, ctx),
    ).rejects.toThrow(/was not added/);
  });

  it("waits for a mailbox before asking Slack", async () => {
    const c = cloud();
    await expect(setup(c, null)(interaction().interact, ctx)).rejects.toThrow(
      /can't receive Slack messages yet/,
    );
    expect(c.installUrl).not.toHaveBeenCalled();
  });

  it("holds Slack frames from the Worker's connect until its grant has had time to make the connection", async () => {
    const realSetTimeout = globalThis.setTimeout;
    let afterCommit: (() => void) | undefined;
    const timers = rs.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      if (delay === 5_000) {
        afterCommit = callback;
        return { unref: () => {} } as never;
      }
      return realSetTimeout(callback, delay);
    }) as never);
    try {
      const events: string[] = [];
      const grant = await makeSlackAppSetup({
        cloud: cloud(),
        depositUrl: async () => DEPOSIT_URL,
        approval: { pollMs: 0, limitMs: 1_000 },
        holdSlackFrames: () => {
          events.push("held");
          return () => events.push("released");
        },
      })(interaction().interact, ctx);
      expect(grant.profile?.teamId).toBe("T_A");
      expect(events).toEqual(["held"]);
      afterCommit?.();
      expect(events).toEqual(["held", "released"]);
    } finally {
      timers.mockRestore();
    }
  });

  it("lets go of its hold at once when the setup fails", async () => {
    const events: string[] = [];
    await expect(
      makeSlackAppSetup({
        cloud: cloud({}, [[]]),
        depositUrl: async () => DEPOSIT_URL,
        approval: { pollMs: 1, limitMs: 5 },
        holdSlackFrames: () => {
          events.push("held");
          return () => events.push("released");
        },
      })(interaction().interact, ctx),
    ).rejects.toThrow(/was not added/);
    expect(events).toEqual(["held", "released"]);
  });

  it("fails the setup with the Worker's reason, in the guardian's words", async () => {
    const c = cloud({
      connect: rs.fn(async () => {
        throw new SlackAppRefused("not_enrolled", "Link it in Settings, then connect again.", 0);
      }),
    });
    await expect(setup(c)(interaction().interact, ctx)).rejects.toThrow(
      "Link it in Settings, then connect again.",
    );
  });
});

describe("the Slack app talker", () => {
  it("connects on start, checks the deposits it is handed with the grant's key, and sends through the Worker", async () => {
    const postMessage = rs.fn(async () => ({ ts: "3.0" }));
    const c = cloud({}, [[WORKSPACE]]);
    const d = descriptor({ api: fakeApi({ postMessage }), cloud: c });
    const k = kit();
    const talker = d.capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, k.kit);
    const faults: unknown[] = [];
    const heard: string[] = [];
    talker?.start(
      (message) => void heard.push(message.content.text),
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toEqual([]);
    expect(c.connect).toHaveBeenCalledWith(DEPOSIT_URL, expect.any(AbortSignal));

    const body = new TextEncoder().encode(
      JSON.stringify({
        type: "event_callback",
        team_id: "T_A",
        event_id: "Ev1",
        event: {
          type: "message",
          channel_type: "im",
          channel: "D1",
          user: "U_GUARDIAN",
          text: "hello",
          ts: "1.0",
        },
      }),
    );
    const read = k.reader();
    const mine = await read?.({
      headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-1") },
      body,
    });
    expect(typeof mine === "object" && mine.messages.map((m) => m.content.text)).toEqual(["hello"]);
    expect(
      await read?.({
        headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "another-rome") },
        body,
      }),
    ).toBe("not_mine");
    // Connections delivers what the mailbox holds; the talker hands nothing on.
    expect(heard).toEqual([]);

    expect(await talker?.send("D1" as never, { text: "hi" } as never)).toMatchObject({
      messageId: "3.0",
    });
    expect(postMessage).toHaveBeenCalledWith(
      "T_A",
      { channel: "D1", markdown: "hi", threadTs: undefined },
      expect.anything(),
    );
    await talker?.stop();
    expect(k.reader()).toBeNull();
  });

  it("has the instance's mailbox drained while it runs, claimed once it reads frames", async () => {
    let claims = 0;
    const k = kit();
    const ingressAtClaim: boolean[] = [];
    const talker = descriptor({
      claimMailbox: () => {
        claims++;
        // The claim resumes a frame the drain held, which must find the reader.
        ingressAtClaim.push(k.reader() !== null);
        return () => {
          claims--;
        };
      },
    }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, k.kit);
    talker?.start(
      () => {},
      () => {},
    );
    expect(claims).toBe(1);
    expect(ingressAtClaim).toEqual([true]);
    await talker?.stop();
    expect(claims).toBe(0);
  });

  it("keeps a new deposit key the Worker gives, and checks deposits with it", async () => {
    const c = cloud({
      connect: rs.fn(async () => ({ depositKey: "key-2", workspaces: [WORKSPACE] })),
    });
    const k = kit();
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    await settle();
    expect(k.persisted).toEqual([{ depositKey: "key-2" }]);
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev2", event: {} }),
    );
    expect(
      await k.reader()?.({
        headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-2") },
        body,
      }),
    ).toMatchObject({ messages: [] });
  });

  it("says the connection is broken when the Worker no longer holds its workspace for this Rome (R8)", async () => {
    const talker = descriptor({ cloud: cloud({}, [[]]) }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      kit().kit,
    );
    const faults: unknown[] = [];
    talker?.start(
      () => {},
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toHaveLength(1);
    expect(faults[0]).toBeInstanceOf(CredentialRejected);
  });

  it("keeps the grant authorized when Rome Cloud refuses this Rome's own token, and retries", async () => {
    for (const refusal of [
      new SlackAppRefused("unauthorized", "Rome Cloud did not accept this Rome.", 401),
      new SlackAppRefused("not_enrolled", "Link it in Settings, then connect again.", 0),
    ]) {
      const talker = descriptor({
        cloud: cloud({
          connect: rs.fn(async () => {
            throw refusal;
          }),
        }),
      }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, kit().kit);
      const faults: unknown[] = [];
      talker?.start(
        () => {},
        (fault) => faults.push(fault),
      );
      await settle();
      expect(faults).toHaveLength(1);
      expect(faults[0]).toBeInstanceOf(Disconnected);
      expect(faults[0]).not.toBeInstanceOf(CredentialRejected);
      expect(String((faults[0] as Disconnected).cause)).toContain("can't reach Rome Cloud");
    }
  });

  it("sends nothing as a refused credential while this Rome can't sign in to Rome Cloud", async () => {
    const talker = descriptor({
      api: fakeApi({
        postMessage: async () => {
          throw new SlackApiError(ROME_CLOUD_UNAVAILABLE, "Rome can't reach Rome Cloud.");
        },
      }),
    }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, kit().kit);
    const failed = await talker
      ?.send("D1" as never, { text: "hi" } as never)
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: ROME_CLOUD_UNAVAILABLE });
    expect(failed).not.toBeInstanceOf(CredentialRejected);
  });

  it("keeps working on the stored key while the Worker is unreachable", async () => {
    const c = cloud({
      connect: rs.fn(async () => {
        throw new SlackAppRefused("http_503", "unavailable", 503);
      }),
    });
    const k = kit();
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    const faults: unknown[] = [];
    talker?.start(
      () => {},
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toEqual([]);
    expect(k.persisted).toEqual([]);
  });

  it("checks deposits with the newest key it kept while the Worker is unreachable, and keeps the others", async () => {
    const c = cloud({
      connect: rs.fn(async () => {
        throw new SlackAppRefused("http_503", "unavailable", 503);
      }),
    });
    const k = kit({}, { depositKey: "key-2" });
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    await settle();
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev3", event: {} }),
    );
    const signed = (key: string) => ({
      headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, key) },
      body,
    });
    // Rome Cloud never said which key it signs with, so a deposit signed
    // with another key stays in the mailbox.
    expect(await k.reader()?.(signed("key-1"))).toBe("not_yet");
    expect(await k.reader()?.(signed("key-2"))).toMatchObject({ messages: [] });
    await talker?.stop();
  });

  it("checks the first deposit with the key it kept, without waiting for Rome Cloud", async () => {
    const c = cloud({ connect: rs.fn(() => new Promise<never>(() => {})) });
    const k = kit({}, { depositKey: "key-2" });
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev4", event: {} }),
    );
    const reader = k.reader();
    if (!reader) throw new Error("no mailbox reader");
    const read = await reader({
      headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-2") },
      body,
    });
    expect(read).toMatchObject({ messages: [] });
    await talker?.stop();
  });

  it("keeps a deposit signed with another key in the mailbox until Rome Cloud has answered", async () => {
    let answer: (connected: { depositKey: string; workspaces: SlackAppWorkspace[] }) => void =
      () => {};
    const c = cloud({
      connect: rs.fn(
        () =>
          new Promise<{ depositKey: string; workspaces: SlackAppWorkspace[] }>((resolve) => {
            answer = resolve;
          }),
      ),
    });
    const k = kit({
      privateState: {
        load: async () => {
          throw new Error("store unavailable");
        },
        save: async () => {},
      },
    });
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev5", event: {} }),
    );
    const signed = (key: string) => ({
      headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, key) },
      body,
    });
    expect(await k.reader()?.(signed("key-2"))).toBe("not_yet");

    answer({ depositKey: "key-2", workspaces: [WORKSPACE] });
    await settle();

    expect(await k.reader()?.(signed("key-2"))).toMatchObject({ messages: [] });
    expect(await k.reader()?.(signed("key-3"))).toBe("not_mine");
    await talker?.stop();
  });

  it("passes on a deposit for another workspace while Rome Cloud has not said the key", async () => {
    const c = cloud({ connect: rs.fn(() => new Promise<never>(() => {})) });
    const k = kit();
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_B", event_id: "Ev7", event: {} }),
    );
    const reader = k.reader();
    if (!reader) throw new Error("no mailbox reader");
    expect(
      await reader({
        headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-1") },
        body,
      }),
    ).toBe("not_mine");
    await talker?.stop();
  });

  it("asks Rome Cloud again until it says the key, and reads the deposits kept meanwhile", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      const c = cloud({
        connect: rs.fn(async () => {
          calls += 1;
          if (calls === 1) throw new SlackAppRefused("http_503", "unavailable", 503);
          return { depositKey: "key-2", workspaces: [WORKSPACE] };
        }),
      });
      const k = kit();
      const talker = descriptor({ cloud: c }).capabilities.talker?.build(
        { material: MATERIAL, expiresAt: "never" },
        k.kit,
      );
      talker?.start(
        () => {},
        () => {},
      );
      const body = new TextEncoder().encode(
        JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev6", event: {} }),
      );
      const signed = {
        headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-2") },
        body,
      };
      await rs.advanceTimersByTimeAsync(0);
      expect(await k.reader()?.(signed)).toBe("not_yet");

      await rs.advanceTimersByTimeAsync(KEY_RETRY_MS);

      expect(calls).toBe(2);
      expect(await k.reader()?.(signed)).toMatchObject({ messages: [] });
      await talker?.stop();
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps a deposit checked before Rome Cloud's answer landed, though it lands while reading", async () => {
    let answer: (connected: { depositKey: string; workspaces: SlackAppWorkspace[] }) => void =
      () => {};
    const c = cloud({
      connect: rs.fn(
        () =>
          new Promise<{ depositKey: string; workspaces: SlackAppWorkspace[] }>((resolve) => {
            answer = resolve;
          }),
      ),
    });
    const k = kit();
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      k.kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    await settle();
    const body = new TextEncoder().encode(
      JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: "Ev8", event: {} }),
    );
    const reader = k.reader();
    if (!reader) throw new Error("no mailbox reader");
    const read = reader({
      headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-2") },
      body,
    });
    answer({ depositKey: "key-2", workspaces: [WORKSPACE] });
    expect(await read).toBe("not_yet");
    await talker?.stop();
  });

  it("asks nothing of Rome Cloud once it stopped, also when stopped right after starting", async () => {
    const connect = rs.fn(async () => ({ depositKey: "key-1", workspaces: [WORKSPACE] }));
    const talker = descriptor({ cloud: cloud({ connect }) }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      kit().kit,
    );
    talker?.start(
      () => {},
      () => {},
    );
    await talker?.stop();
    await settle();
    expect(connect).not.toHaveBeenCalled();
  });

  it("asks again when it could not read where its mailbox is", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let lookups = 0;
      const connect = rs.fn(async () => ({ depositKey: "key-1", workspaces: [WORKSPACE] }));
      const talker = descriptor({
        cloud: cloud({ connect }),
        depositUrl: async () => {
          lookups += 1;
          if (lookups === 1) throw new Error("settings unavailable");
          return "https://ingest.test/h/a.b";
        },
      }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, kit().kit);
      talker?.start(
        () => {},
        () => {},
      );
      await rs.advanceTimersByTimeAsync(KEY_RETRY_MS);
      expect(connect).toHaveBeenCalledTimes(1);
      await talker?.stop();
    } finally {
      rs.useRealTimers();
    }
  });

  it("stops asking Rome Cloud for the key once it stops", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const connect = rs.fn(async () => {
        throw new SlackAppRefused("http_503", "unavailable", 503);
      });
      const talker = descriptor({ cloud: cloud({ connect }) }).capabilities.talker?.build(
        { material: MATERIAL, expiresAt: "never" },
        kit().kit,
      );
      talker?.start(
        () => {},
        () => {},
      );
      await rs.advanceTimersByTimeAsync(0);
      await talker?.stop();
      await rs.advanceTimersByTimeAsync(60 * 60_000);
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      rs.useRealTimers();
    }
  });

  it("says a grant that held a Slack token on this Rome needs approving again (R15)", async () => {
    const c = cloud();
    const k = kit();
    const talker = descriptor({ cloud: c }).capabilities.talker?.build(
      {
        material: {
          teamId: "T_A",
          botUserId: "U_BOT",
          botToken: "xoxb-old",
          forwardSecret: "secret",
          connectUrl: "wss://relay.test/c/mbx",
          drainKey: "k",
        },
        expiresAt: "never",
      },
      k.kit,
    );
    const faults: unknown[] = [];
    talker?.start(
      () => {},
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toHaveLength(1);
    expect(faults[0]).toBeInstanceOf(CredentialRejected);
    expect(String((faults[0] as CredentialRejected).cause)).toContain(REAPPROVE_FOR_GATEWAY);
    expect(c.connect).not.toHaveBeenCalled();
    expect(k.reader()).toBeNull();
    await expect(talker?.send("D1" as never, { text: "hi" } as never)).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });
});

describe("the Slack app's channels in chat settings", () => {
  function channelTalker(memberChannels: SlackAppWebApi["memberChannels"]) {
    return descriptor({ api: fakeApi({ memberChannels }) }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      kit().kit,
    );
  }

  it("reacts through the Worker, and takes no reaction once Slack refuses the app's reactions", async () => {
    const addReaction = rs.fn<SlackAppWebApi["addReaction"]>(async () => {});
    const talker = descriptor({ api: fakeApi({ addReaction }) }).capabilities.talker?.build(
      { material: MATERIAL, expiresAt: "never" },
      kit().kit,
    );

    await talker?.reactions?.add("C_NEWS" as never, "1.0", "👀");
    expect(addReaction).toHaveBeenCalledWith(
      "T_A",
      { channel: "C_NEWS", timestamp: "1.0", name: "eyes" },
      expect.anything(),
    );

    // Any other refusal leaves reactions on.
    addReaction.mockRejectedValueOnce(new SlackApiError("message_not_found"));
    await expect(talker?.reactions?.add("C_NEWS" as never, "2.0", "👀")).rejects.toThrow();
    expect(talker?.reactions).toBeDefined();

    // A workspace approved before the app asked for reactions:write.
    addReaction.mockRejectedValueOnce(new SlackApiError("missing_scope"));
    await expect(talker?.reactions?.add("C_NEWS" as never, "3.0", "😂")).rejects.toThrow();
    expect(talker?.reactions).toBeUndefined();
  });

  it("takes no reaction once the Worker refuses Slack's reaction calls", async () => {
    const talker = descriptor({
      api: fakeApi({
        removeReaction: async () => {
          throw new SlackApiError("method_not_allowed");
        },
      }),
    }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, kit().kit);

    await expect(talker?.reactions?.remove("C_NEWS" as never, "1.0", "👀")).rejects.toThrow();
    expect(talker?.reactions).toBeUndefined();
  });

  it("reads a refused token on a reaction as the credential Slack no longer takes", async () => {
    const talker = descriptor({
      api: fakeApi({
        addReaction: async () => {
          throw new SlackApiError("token_revoked");
        },
      }),
    }).capabilities.talker?.build({ material: MATERIAL, expiresAt: "never" }, kit().kit);

    await expect(talker?.reactions?.add("C_NEWS" as never, "1.0", "👀")).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });

  it("lists the channels the app is a member of by name, and finds one by part of it", async () => {
    const talker = channelTalker(async () => ({
      channels: [
        { id: "C_NEWS", name: "news", isPrivate: false },
        { id: "G_OPS", name: "ops", isPrivate: true },
      ],
    }));

    const all = await talker?.directory?.listConversations({ limit: 10 });
    const found = await talker?.directory?.listConversations({ query: "#NE", limit: 10 });

    expect(all?.conversations.map((each) => each.displayName)).toEqual(["#news", "#ops"]);
    expect(found?.conversations).toEqual([
      {
        ref: { connectionId: "c1", chatId: "C_NEWS" },
        connectionKind: "slack_app",
        service: "slack_app",
        kind: "channel",
        displayName: "#news",
      },
    ]);
  });

  it("reports a workspace the Worker no longer holds as a rejected credential", async () => {
    const talker = channelTalker(async () => {
      throw new SlackApiError("app_uninstalled");
    });

    await expect(talker?.directory?.listConversations({ limit: 10 })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });
});

describe("disconnecting the Slack app in Rome (R8)", () => {
  const signal = new AbortController().signal;

  it("asks the Worker to revoke the token at Slack and let go of the workspace", async () => {
    const c = cloud();
    await descriptor({ cloud: c }).onDisconnect?.(
      { material: MATERIAL, expiresAt: "never" } as never,
      { signal } as never,
    );
    expect(c.disconnect).toHaveBeenCalledWith(signal);
  });

  it("revokes at Slack a token a grant from before the Worker holds, and still disconnects when Slack refuses", async () => {
    for (const answer of [null, "ratelimited"]) {
      const c = cloud();
      const revoked: string[] = [];
      await descriptor({
        cloud: c,
        revokeLegacyToken: async (token) => {
          revoked.push(token);
          return answer;
        },
      }).onDisconnect?.(
        { material: { botToken: "xoxb-old", teamId: "T_A" }, expiresAt: "never" } as never,
        { signal } as never,
      );
      expect(revoked).toEqual(["xoxb-old"]);
      expect(c.disconnect).toHaveBeenCalledWith(signal);
    }
  });

  it("makes no call to Slack for a grant with no token", async () => {
    const revoked: string[] = [];
    await descriptor({
      revokeLegacyToken: async (token) => {
        revoked.push(token);
        return null;
      },
    }).onDisconnect?.({ material: MATERIAL, expiresAt: "never" } as never, { signal } as never);
    expect(revoked).toEqual([]);
  });

  it("says the Worker kept the workspace when it could not let go", async () => {
    const c = cloud({
      disconnect: rs.fn(async () => {
        throw new SlackAppRefused("http_503", "unavailable", 503);
      }),
    });
    await expect(
      descriptor({ cloud: c }).onDisconnect?.(
        { material: MATERIAL, expiresAt: "never" } as never,
        { signal } as never,
      ),
    ).rejects.toThrow(/did not let go of this Rome/);
  });
});
