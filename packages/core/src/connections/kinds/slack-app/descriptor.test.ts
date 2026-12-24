import { SetupSession } from "../../setup/session.js";
import { describe, expect, it, onTestFinished, rs } from "@rstest/core";
import { fakeKit, runSetup, driven } from "../../test-fixtures.js";
import type { SecretRecord } from "../../types.js";
import { Effect } from "effect";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { depositSignature, SLACK_SIGNATURE_HEADER } from "./deposit.js";
import { RomeCloudUnavailable, SlackRefused, SlackUnreachable, slackRefusal } from "./errors.js";
import type { SlackAppCloud, SlackAppWorkspace } from "./rome-cloud.js";
import { slackReadGates } from "./read-gate.js";
import type { SlackAppClient, SlackAppWebApi } from "./web-api.js";
import type { SetupForm, SetupInteraction, SetupView } from "../../setup/types.js";
import {
  makeSlackAppDescriptor,
  makeSlackAppSetup,
  REAPPROVE_FOR_GATEWAY,
  type SlackAppDescriptorDeps,
  slackAppAccountId,
} from "./descriptor.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";
import type { ChatId } from "@rome-os/app-runtime";

const DEPOSIT_URL = "https://ingest.test/h/mbx.sig";
const INSTALL_URL = "https://slack.com/oauth/v2/authorize?state=s";

const WORKSPACE: SlackAppWorkspace = {
  teamId: "T_A",
  teamName: "Acme",
  botUserId: "U_BOT",
  installerUserId: "U_GUARDIAN",
  boundAt: 2_000,
};

/** The Worker and Rome Cloud: `held` is what the Worker holds for this Rome,
 *  listed in turn by each call to `workspaces`, the last one from then on. */
function cloud(
  overrides: Partial<SlackAppCloud> = {},
  held: SlackAppWorkspace[][] = [[], [WORKSPACE]],
): SlackAppCloud {
  let listed = 0;
  return {
    connect: rs.fn(() => Effect.succeed({ depositKey: "key-1", workspaces: held[0] ?? [] })),
    disconnect: rs.fn(() => Effect.void),
    release: rs.fn(() => Effect.void),
    workspaces: rs.fn(() => Effect.succeed(held[Math.min(listed++, held.length - 1)] ?? [])),
    installUrl: rs.fn(() => Effect.succeed(INSTALL_URL)),
    accountLinkUrl: rs.fn(() => Effect.succeed("https://slack.com/openid/connect/authorize")),
    ...overrides,
  };
}

function interaction() {
  const prompts: SetupForm[] = [];
  const redirects: string[] = [];
  const shown: SetupView[] = [];
  const interact: SetupInteraction = {
    prompt: (form) =>
      Effect.sync(() => {
        prompts.push(form);
        return {};
      }),
    show: (view) => {
      shown.push(view);
    },
    redirect: (url) =>
      Effect.sync(() => {
        redirects.push(url);
        return {};
      }),
  };
  return { interact, prompts, redirects, shown };
}

const fast = { pollMs: 1, limitMs: 1_000 };

function setup(c: SlackAppCloud, depositUrl: string | null = DEPOSIT_URL) {
  return makeSlackAppSetup({ cloud: c, depositUrl: async () => depositUrl, approval: fast });
}

function fakeApi(overrides: Partial<SlackAppClient> = {}): SlackAppClient {
  return {
    readGates: slackReadGates,
    postMessage: () => Effect.succeed({ ts: "3.0" }),
    openDirectMessage: () => Effect.succeed("D1"),
    userName: () => Effect.succeed({}),
    conversationHistory: () => Effect.succeed({ messages: [], hasMore: false }),
    conversationReplies: () => Effect.succeed({ messages: [] }),
    memberChannels: () => Effect.succeed({ channels: [] }),
    addReaction: () => Effect.void,
    removeReaction: () => Effect.void,
    postEphemeral: () => Effect.void,
    ...overrides,
  };
}

function descriptor(overrides: Partial<SlackAppDescriptorDeps> = {}) {
  return makeSlackAppDescriptor({
    readBack: async () => {},
    api: fakeApi(),
    cloud: cloud({}, [[WORKSPACE]]),
    depositUrl: async () => DEPOSIT_URL,
    approval: fast,
    othersConnected: () => false,
    ...overrides,
  });
}

const MATERIAL = { teamId: "T_A", botUserId: "U_BOT", depositKey: "key-1" };

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("connecting Rome's Slack app (R1)", () => {
  it("asks for Slack's link in the name of the person who started the setup", async () => {
    const c = cloud();
    await runSetup(setup(c), interaction().interact, { startedBy: "acct-member" });
    expect(c.installUrl).toHaveBeenCalledWith("acct-member");
  });

  it("goes from Connect through Slack's approve screen to a grant with no form and no Slack token", async () => {
    const c = cloud();
    const { interact, prompts, shown } = interaction();
    const grant = await runSetup(setup(c), interact);

    expect(prompts).toHaveLength(0);
    expect(c.connect).toHaveBeenCalledWith(DEPOSIT_URL);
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
    const grant = await runSetup(
      setup(cloud({}, [[before], [before], [WORKSPACE]])),
      interaction().interact,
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
      runSetup(
        makeSlackAppSetup({
          cloud: cloud({}, [[]]),
          depositUrl: async () => DEPOSIT_URL,
          approval: { pollMs: 1, limitMs: 5 },
        }),
        interaction().interact,
      ),
    ).rejects.toThrow(/was not added/);
  });

  it("takes an approval that a poll asked before the deadline answers after it", async () => {
    rs.useFakeTimers();
    onTestFinished(() => {
      rs.useRealTimers();
    });
    let answer: (workspaces: SlackAppWorkspace[]) => void = () => {};
    const late = cloud({}, [[]]);
    late.workspaces = rs
      .fn<SlackAppCloud["workspaces"]>()
      .mockReturnValueOnce(Effect.succeed([]))
      .mockImplementationOnce(() =>
        Effect.promise(() => new Promise<SlackAppWorkspace[]>((resolve) => (answer = resolve))),
      );
    const connecting = runSetup(
      makeSlackAppSetup({
        cloud: late,
        depositUrl: async () => DEPOSIT_URL,
        approval: { pollMs: 5, limitMs: 20 },
      }),
      interaction().interact,
    );
    await rs.advanceTimersByTimeAsync(10);
    expect(late.workspaces).toHaveBeenCalledTimes(2);
    await rs.advanceTimersByTimeAsync(30);
    answer([WORKSPACE]);
    expect((await connecting).profile).toMatchObject({ teamId: WORKSPACE.teamId });
  });

  it("waits for a mailbox before asking Slack", async () => {
    const c = cloud();
    await expect(runSetup(setup(c, null), interaction().interact)).rejects.toThrow(
      /can't receive Slack messages yet/,
    );
    expect(c.installUrl).not.toHaveBeenCalled();
  });

  it("holds Slack frames from the Worker's connect until its grant has made the connection", async () => {
    const events: string[] = [];
    const session = new SetupSession({
      fn: makeSlackAppSetup({
        cloud: cloud(),
        depositUrl: async () => DEPOSIT_URL,
        approval: { pollMs: 0, limitMs: 1_000 },
        holdSlackFrames: () => {
          events.push("held");
          return () => events.push("released");
        },
      }),
      commit: async (grant) => {
        expect(grant.profile?.teamId).toBe("T_A");
        await settle();
        events.push("connected");
      },
    });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    await settle();
    expect(events).toEqual(["held", "connected", "released"]);
  });

  it("lets go of its hold at once when the setup fails", async () => {
    const events: string[] = [];
    await expect(
      runSetup(
        makeSlackAppSetup({
          cloud: cloud({}, [[]]),
          depositUrl: async () => DEPOSIT_URL,
          approval: { pollMs: 1, limitMs: 5 },
          holdSlackFrames: () => {
            events.push("held");
            return () => events.push("released");
          },
        }),
        interaction().interact,
      ),
    ).rejects.toThrow(/was not added/);
    expect(events).toEqual(["held", "released"]);
  });

  it("fails the setup with the Worker's reason, in the guardian's words", async () => {
    const c = cloud({
      connect: rs.fn(() =>
        Effect.fail(
          new RomeCloudUnavailable({
            code: "not_enrolled",
            message: "Link it in Settings, then connect again.",
          }),
        ),
      ),
    });
    await expect(runSetup(setup(c), interaction().interact)).rejects.toThrow(
      "Link it in Settings, then connect again.",
    );
  });
});

describe("the Slack app talker", () => {
  it("connects on start, checks the deposits it is handed with the grant's key, and sends through the Worker", async () => {
    const postMessage = rs.fn(() => Effect.succeed({ ts: "3.0" }));
    const c = cloud({}, [[WORKSPACE]]);
    const d = descriptor({ api: fakeApi({ postMessage }), cloud: c });
    const k = fakeKit();
    const talker = driven(
      d.capabilities.messaging!.createClient({ material: MATERIAL, expiresAt: "never" }, k.kit),
    );
    const faults: unknown[] = [];
    const heard: string[] = [];
    talker?.start(
      (message) => void heard.push(message.content.text),
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toEqual([]);
    expect(c.connect).toHaveBeenCalledWith(DEPOSIT_URL);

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
    expect(postMessage).toHaveBeenCalledWith("T_A", {
      channel: "D1",
      markdown: "hi",
      threadTs: undefined,
    });
    await talker?.stop();
    expect(k.reader()).toBeUndefined();
  });

  it("has the instance's mailbox drained while it runs, claimed once it reads frames", async () => {
    let claims = 0;
    const k = fakeKit();
    const ingressAtClaim: boolean[] = [];
    const talker = driven(
      descriptor({
        claimMailbox: () => {
          claims++;
          // The claim resumes a frame the drain held, which must find the reader.
          ingressAtClaim.push(k.reader() !== undefined);
          return () => {
            claims--;
          };
        },
      }).capabilities.messaging!.createClient({ material: MATERIAL, expiresAt: "never" }, k.kit),
    );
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
      connect: rs.fn(() => Effect.succeed({ depositKey: "key-2", workspaces: [WORKSPACE] })),
    });
    const k = fakeKit();
    const talker = driven(
      descriptor({ cloud: c }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        k.kit,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await settle();
    expect(k.saved).toEqual([{ depositKey: "key-2" }]);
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
    const talker = driven(
      descriptor({ cloud: cloud({}, [[]]) }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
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
      new RomeCloudUnavailable({
        code: "unauthorized",
        message: "Rome Cloud did not accept this Rome.",
      }),
      new RomeCloudUnavailable({
        code: "not_enrolled",
        message: "Link it in Settings, then connect again.",
      }),
    ]) {
      const talker = driven(
        descriptor({
          cloud: cloud({
            connect: rs.fn(() => Effect.fail(refusal)),
          }),
        }).capabilities.messaging!.createClient(
          { material: MATERIAL, expiresAt: "never" },
          fakeKit().kit,
        ),
      );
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
    const talker = driven(
      descriptor({
        api: fakeApi({
          postMessage: () =>
            Effect.fail(
              new RomeCloudUnavailable({
                code: "unauthorized",
                message: "Rome can't reach Rome Cloud.",
              }),
            ),
        }),
      }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
    );
    const failed = await talker
      ?.send("D1" as never, { text: "hi" } as never)
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RomeCloudUnavailable);
    expect(failed).not.toBeInstanceOf(CredentialRejected);
  });

  it("keeps working on the stored key while the Worker is unreachable", async () => {
    const c = cloud({
      connect: rs.fn(() =>
        Effect.fail(new SlackRefused({ code: "http_503", message: "unavailable" })),
      ),
    });
    const k = fakeKit();
    const talker = driven(
      descriptor({ cloud: c }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        k.kit,
      ),
    );
    const faults: unknown[] = [];
    talker?.start(
      () => {},
      (fault) => faults.push(fault),
    );
    await settle();
    expect(faults).toEqual([]);
    expect(k.saved).toEqual([]);
  });

  it("checks deposits with the newest key it kept while the Worker is unreachable", async () => {
    const c = cloud({
      connect: rs.fn(() =>
        Effect.fail(new SlackRefused({ code: "http_503", message: "unavailable" })),
      ),
    });
    const k = fakeKit({ kept: { depositKey: "key-2" } });
    const talker = driven(
      descriptor({ cloud: c }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        k.kit,
      ),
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
    expect(await k.reader()?.(signed("key-1"))).toBe("not_mine");
    expect(await k.reader()?.(signed("key-2"))).not.toBe("not_mine");
    await talker?.stop();
  });

  it("checks the first deposit with the key it kept, without waiting for Rome Cloud", async () => {
    const c = cloud({ connect: rs.fn(() => Effect.never) });
    const k = fakeKit({ kept: { depositKey: "key-2" } });
    const talker = driven(
      descriptor({ cloud: c }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        k.kit,
      ),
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

  it("asks nothing of Rome Cloud once it stopped, also when stopped right after starting", async () => {
    const connect = rs.fn(() => Effect.succeed({ depositKey: "key-1", workspaces: [WORKSPACE] }));
    const talker = driven(
      descriptor({ cloud: cloud({ connect }) }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await talker?.stop();
    await settle();
    expect(connect).not.toHaveBeenCalled();
  });

  it("says a grant that held a Slack token on this Rome needs approving again (R15)", async () => {
    const c = cloud();
    const k = fakeKit();
    const talker = driven(
      descriptor({ cloud: c }).capabilities.messaging!.createClient(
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
      ),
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
    expect(k.reader()).toBeUndefined();
    await expect(talker?.send("D1" as never, { text: "hi" } as never)).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });
});

describe("the Slack app's channels in chat settings", () => {
  function channelTalker(memberChannels: SlackAppWebApi["memberChannels"]) {
    return driven(
      descriptor({ api: fakeApi({ memberChannels }) }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
    );
  }

  it("reacts through the Worker, and fails each reaction Slack refuses", async () => {
    const addReaction = rs.fn<SlackAppWebApi["addReaction"]>(() => Effect.void);
    const talker = driven(
      descriptor({ api: fakeApi({ addReaction }) }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
    );

    await talker?.reactions?.add("C_NEWS" as never, "1.0", "👀");
    expect(addReaction).toHaveBeenCalledWith("T_A", {
      channel: "C_NEWS",
      timestamp: "1.0",
      name: "eyes",
    });

    // A workspace approved before the app asked for reactions:write refuses every one.
    addReaction.mockReturnValue(Effect.fail(slackRefusal("missing_scope")));
    await expect(talker?.reactions?.add("C_NEWS" as never, "2.0", "😂")).rejects.toThrow();
    await expect(talker?.reactions?.add("C_NEWS" as never, "3.0", "😂")).rejects.toThrow(
      "missing_scope",
    );
  });

  it("reads a refused token on a reaction as the credential Slack no longer takes", async () => {
    const talker = driven(
      descriptor({
        api: fakeApi({
          addReaction: () => Effect.fail(slackRefusal("token_revoked")),
        }),
      }).capabilities.messaging!.createClient(
        { material: MATERIAL, expiresAt: "never" },
        fakeKit().kit,
      ),
    );

    await expect(talker?.reactions?.add("C_NEWS" as never, "1.0", "👀")).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });

  it("lists the channels the app is a member of by name, and finds one by part of it", async () => {
    const talker = channelTalker(() =>
      Effect.succeed({
        channels: [
          { id: "C_NEWS", name: "news", isPrivate: false },
          { id: "G_OPS", name: "ops", isPrivate: true },
        ],
      }),
    );

    const all = await talker?.chats?.list({ limit: 10 });
    const found = await talker?.chats?.list({ query: "#NE", limit: 10 });

    expect(all?.conversations.map((each) => each.displayName)).toEqual(["#news", "#ops"]);
    expect(found?.conversations).toEqual([
      {
        ref: { connectionId: "conn-1", chatId: "C_NEWS" },
        connectionKind: "slack_app",
        service: "slack_app",
        kind: "channel",
        displayName: "#news",
      },
    ]);
  });

  it("reports a workspace the Worker no longer holds as a rejected credential", async () => {
    const talker = channelTalker(() => Effect.fail(slackRefusal("app_uninstalled")));

    await expect(talker?.chats?.list({ limit: 10 })).rejects.toBeInstanceOf(CredentialRejected);
  });
});

describe("a Slack workspace as a call names it", () => {
  const { accountText } = descriptor();

  it("tells two workspaces of one name apart", () => {
    const named = (teamId: string) =>
      accountText!({ teamId, botUserId: "U_BOT", workspaceName: "Acme" });
    expect([named("T_A"), named("T_B")]).toEqual(["Acme (T_A)", "Acme (T_B)"]);
  });

  it("is the workspace's id when Slack gave no name", () => {
    expect(accountText!({ teamId: "T_A", botUserId: "U_BOT" })).toBe("T_A");
  });
});

describe("disconnecting the Slack app in Rome (R8)", () => {
  const disconnect = (overrides: Parameters<typeof descriptor>[0], material: SecretRecord) =>
    Effect.runPromise(
      descriptor(overrides).adapter!.revokeAccess!("https://slack.com/api", {
        material,
        expiresAt: "never",
      }),
    );

  it("asks the Worker to revoke the token at Slack and let go of the workspace", async () => {
    const c = cloud();
    await disconnect({ cloud: c }, MATERIAL);
    expect(c.disconnect).toHaveBeenCalledTimes(1);
    expect(c.release).not.toHaveBeenCalled();
  });

  it("asks the Worker to let go of no other workspace while another is connected", async () => {
    const c = cloud();
    const others = { cloud: c, othersConnected: () => true };
    await disconnect(others, MATERIAL);
    // A grant from before the Worker that never learned its workspace.
    await disconnect({ ...others, revokeLegacyToken: async () => null }, { botToken: "xoxb-old" });
    expect(c.release).toHaveBeenCalledTimes(1);
    expect(c.release).toHaveBeenCalledWith("T_A");
    expect(c.disconnect).not.toHaveBeenCalled();
  });

  it("revokes at Slack a token a grant from before the Worker holds, and still disconnects when Slack refuses", async () => {
    for (const answer of [null, "ratelimited"]) {
      const c = cloud();
      const revoked: string[] = [];
      await disconnect(
        {
          cloud: c,
          revokeLegacyToken: async (token) => {
            revoked.push(token);
            return answer;
          },
        },
        { botToken: "xoxb-old", teamId: "T_A" },
      );
      expect(revoked).toEqual(["xoxb-old"]);
      expect(c.disconnect).toHaveBeenCalledTimes(1);
    }
  });

  it("makes no call to Slack for a grant with no token", async () => {
    const revoked: string[] = [];
    await disconnect(
      {
        revokeLegacyToken: async (token) => {
          revoked.push(token);
          return null;
        },
      },
      MATERIAL,
    );
    expect(revoked).toEqual([]);
  });

  it("says the Worker kept the workspace when it could not let go", async () => {
    const c = cloud({
      disconnect: rs.fn(() =>
        Effect.fail(new SlackRefused({ code: "http_503", message: "unavailable" })),
      ),
    });
    await expect(disconnect({ cloud: c }, MATERIAL)).rejects.toThrow(/did not let go of this Rome/);
  });
});

describeMessagingAdapter("slack_app", () => {
  const sent: { to: string; text: string }[] = [];
  let id = 0;
  return {
    descriptor: descriptor({
      api: fakeApi({
        postMessage: (_team, message) =>
          Effect.sync(() => {
            sent.push({ to: message.channel, text: message.markdown ?? "" });
            return { ts: "3.0" };
          }),
      }),
    }),
    credential: { material: MATERIAL, expiresAt: "never" },
    profile: {
      teamId: "T_A",
      workspaceName: "Acme",
      botUserId: "U_BOT",
      installerUserId: "U_GUARDIAN",
    },
    chatId: "D1" as ChatId,
    heardIn: { chatId: "D1", accountId: "T_A/U_GUARDIAN" },
    say: (text, { registry, connectionId }) => {
      const event = {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: "U_GUARDIAN",
        text,
        ts: `${++id}.0`,
      };
      const body = new TextEncoder().encode(
        JSON.stringify({ type: "event_callback", team_id: "T_A", event_id: `Ev${id}`, event }),
      );
      return registry.receive(connectionId, {
        headers: { [SLACK_SIGNATURE_HEADER]: depositSignature(body, "key-1") },
        body,
      });
    },
    sent: () => sent,
  };
});
