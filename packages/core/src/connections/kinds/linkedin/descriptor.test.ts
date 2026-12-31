import { accessOf } from "../../access.js";
import { runSetup, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChatId } from "@rome-os/app-runtime";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { CredentialRejected } from "../../errors.js";
import type { Credential } from "../../types.js";
import {
  createLinkedInDescriptor,
  linkedinMessaging,
  type LinkedInDescriptorDeps,
} from "./descriptor.js";
import type { OpencliResult, RunOpencli } from "./linkedin-cli.js";
import type { LinkedInMessageInput, LinkedInSyncSink } from "./linkedin-sync.js";
import { fakeOpencli, settled, sharedBrowser } from "./test-fakes.js";
import { type ReceiveFault } from "../../messaging/adapter.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";

const ok = (payload: unknown): OpencliResult => ({
  code: 0,
  stdout: JSON.stringify(payload),
  stderr: "",
});
const signedOut = ok({ logged_in: false });
const signedIn = ok({ logged_in: true, plain_id: "12345", public_id: "ada", name: "Ada" });
const down: OpencliResult = { code: 1, stdout: "", stderr: "cdp unreachable" };
const cred: Credential = { material: { custody: "server-browser" }, expiresAt: "never" };

const clock = () => Effect.runSync(TestClock.make().pipe(Scope.provide(Scope.makeUnsafe())));

async function advance(on: TestClock.TestClock, ms: number): Promise<void> {
  await Effect.runPromise(settled);
  await Effect.runPromise(on.adjust(ms));
  await Effect.runPromise(settled);
}

describe("connecting LinkedIn", () => {
  /** Starts a connect whose browser answers each `whoami` with `answer()`. */
  function connect(answer: () => OpencliResult) {
    const time = clock();
    const cancel = new AbortController();
    const probes = rs.fn(async (_args: string[]) => answer());
    const openLoginTab = rs.fn(async () => true);
    const show = rs.fn();
    const setup = accessOf(
      createLinkedInDescriptor({
        syncSinkOf: () => ({}) as LinkedInSyncSink,
        minIntervalMs: 60_000,
        maxIntervalMs: 60_000,
        grants: async () => [],
        browsers: sharedBrowser(fakeOpencli(probes), openLoginTab),
        clock: time,
      }),
    ).requestAccess;
    const outcome = runSetup(setup!, { show }, { signal: cancel.signal }).then(
      (grant) => ({ grant }),
      (error: unknown) => ({ error }),
    );
    return { time, cancel, probes, openLoginTab, show, outcome };
  }

  it("connects at once when the browser is signed in already", async () => {
    const { outcome, show, openLoginTab } = connect(() => signedIn);
    expect(await outcome).toMatchObject({
      grant: { profile: { plainId: "12345", displayName: "Ada" } },
    });
    expect(show).not.toHaveBeenCalled();
    expect(openLoginTab).not.toHaveBeenCalled();
  });

  it("waits for the sign-in, through probes that fail", async () => {
    let answer = signedOut;
    const { time, outcome, show, openLoginTab, probes } = connect(() => answer);
    await advance(time, 0);
    expect(openLoginTab).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    answer = down;
    await advance(time, 5_000);
    answer = signedIn;
    await advance(time, 5_000);
    expect(await outcome).toMatchObject({ grant: { profile: { publicId: "ada" } } });
    expect(probes).toHaveBeenCalledTimes(4);
  });

  it("gives up after ten minutes without a sign-in", async () => {
    const { time, outcome } = connect(() => signedOut);
    for (let minute = 0; minute < 11; minute++) await advance(time, 60_000);
    expect(await outcome).toEqual({
      error: expect.objectContaining({
        message: expect.stringContaining("Timed out waiting for the LinkedIn login"),
      }),
    });
  });

  it("counts the ten minutes from the start of the wait, slow probes included", async () => {
    const minute = 60_000;
    const time = clock();
    let probes = 0;
    const setup = accessOf(
      createLinkedInDescriptor({
        syncSinkOf: () => ({}) as LinkedInSyncSink,
        minIntervalMs: minute,
        maxIntervalMs: minute,
        // The check before the wait answers at once, each later probe in 90 s.
        grants: async () => [],
        browsers: sharedBrowser(() =>
          Effect.suspend(() =>
            Effect.delay(Effect.succeed(signedOut), probes++ === 0 ? 0 : 90_000),
          ),
        ),
        clock: time,
      }),
    ).requestAccess;
    let ended = false;
    const outcome = runSetup(setup!, { show: () => {} }).catch(() => {
      ended = true;
    });
    // Seven probes, 95 s apart, the last begun at 9:30 and answered at 11:00.
    for (let s = 0; s < 660; s += 5) await advance(time, 5_000);
    await outcome;
    expect(ended).toBe(true);
    expect(probes).toBe(8);
  });

  it("stops asking once cancelled", async () => {
    const { time, cancel, outcome, probes } = connect(() => signedOut);
    await advance(time, 5_000);
    const asked = probes.mock.calls.length;
    cancel.abort();
    expect(await outcome).toHaveProperty("error");
    await advance(time, 60_000);
    expect(probes).toHaveBeenCalledTimes(asked);
  });
});

describe("renewing the LinkedIn session", () => {
  const renewOn = (answer: OpencliResult) =>
    Effect.runPromise(
      accessOf(
        createLinkedInDescriptor({
          syncSinkOf: () => ({}) as LinkedInSyncSink,
          minIntervalMs: 60_000,
          maxIntervalMs: 60_000,
          grants: async () => [],
          browsers: sharedBrowser(fakeOpencli(async () => answer)),
        }),
      ).renewAccess(cred, undefined),
    );

  it("needs a new sign-in only when the browser is signed out", async () => {
    expect(await renewOn(signedIn)).toBe(cred);
    expect(await renewOn(down)).toBe(cred);
    await expect(renewOn(signedOut)).rejects.toBeInstanceOf(CredentialRejected);
  });
});

describe("the LinkedIn talker", () => {
  const started: DrivenTalker[] = [];
  afterEach(async () => {
    for (const talker of started.splice(0)) await talker.stop();
  });

  function talkerOn(run: RunOpencli, sink: Partial<LinkedInSyncSink> = {}) {
    const time = clock();
    const faults: ReceiveFault[] = [];
    const talker = driven(
      linkedinMessaging({
        syncSinkOf: () => sink as LinkedInSyncSink,
        minIntervalMs: 60_000,
        maxIntervalMs: 60_000,
        grants: async () => [],
        browsers: sharedBrowser(run),
        clock: time,
      }).createClient(cred, {} as never),
    );
    const start = () => {
      started.push(talker);
      talker.start(
        () => {},
        (fault) => faults.push(fault),
      );
    };
    return { time, faults, talker, start };
  }

  it.each([
    { reaches: "42", mirror: "42" },
    { reaches: null, mirror: "" },
  ])("syncs into the mirror of the account its grant reaches: $reaches", ({ reaches, mirror }) => {
    const syncSinkOf = rs.fn((_accountId: string) => ({}) as LinkedInSyncSink);
    linkedinMessaging({
      syncSinkOf,
      grants: async () => [],
      minIntervalMs: 60_000,
      maxIntervalMs: 60_000,
      browsers: sharedBrowser(fakeOpencli(async () => ok([]))),
    }).createClient(cred, { account: { id: reaches } } as never);

    expect(syncSinkOf.mock.calls).toEqual([[mirror]]);
  });

  it("reports a signed-out session as a refused credential", async () => {
    const { time, faults, start } = talkerOn(
      fakeOpencli(async () => ({ code: 69, stdout: "", stderr: "AUTH_REQUIRED" })),
    );
    start();
    await advance(time, 0);
    expect(faults).toEqual([expect.any(CredentialRejected)]);
  });

  it("ends the command in flight when stopped, and polls no more", async () => {
    let asked = 0;
    let ended = 0;
    const { time, talker, start } = talkerOn(() =>
      Effect.suspend(() => {
        asked++;
        return Effect.onInterrupt(Effect.never, () => Effect.sync(() => void ended++));
      }),
    );
    start();
    await advance(time, 0);
    await talker.stop();
    expect(ended).toBe(1);
    await advance(time, 60 * 60_000);
    expect(asked).toBe(1);
  });

  describe("stopped in the middle of a store write", () => {
    /** A talker stopped while the store call `write` is pending. Answers the
     *  store calls made and commands asked for, once it has stopped. */
    async function stopDuring(write: string) {
      const calls: string[] = [];
      const commands: string[] = [];
      let finish = () => {};
      const call = (name: string, answer?: unknown) => (): Promise<never> => {
        calls.push(name);
        return name === write
          ? new Promise((resolve) => (finish = () => resolve(answer as never)))
          : Promise.resolve(answer as never);
      };
      const thread = {
        thread_id: "t1",
        thread_url: "https://www.linkedin.com/messaging/thread/t1/",
      };
      const answers: Record<string, unknown> = {
        inbox: [thread],
        "thread-snapshot": [{ thread_id: "t1", message_id: "m1" }],
        "thread-participants": [{ thread_id: "t1", participant_id: "ACoAAda", is_self: false }],
      };
      const { time, talker, start } = talkerOn(
        fakeOpencli(async (args) => {
          commands.push(args[1]!);
          return ok(answers[args[1]!]);
        }),
        {
          getThreadCursors: call("cursors", new Map()),
          upsertThreads: call("threads"),
          upsertMessages: call("messages"),
          markThreadSynced: call("synced"),
          replaceThreadParticipantMembership: call("membership"),
          getParticipantProfileSyncStates: call("profile-states", new Map()),
          upsertParticipantProfile: call("profile"),
          recordParticipantProfileSyncFailure: call("profile-failure"),
        },
      );
      start();
      await advance(time, 0);
      expect(calls.at(-1)).toBe(write);
      const stopped = talker.stop();
      finish();
      await stopped;
      return { calls, commands };
    }

    it("finishes a snapshot it has read, and asks for nothing more", async () => {
      const { calls, commands } = await stopDuring("messages");
      expect(calls).toEqual(["cursors", "threads", "messages", "synced"]);
      expect(commands).toEqual(["inbox", "thread-snapshot"]);
    });

    it("finishes a membership it has read, with its members' profiles", async () => {
      const { calls } = await stopDuring("membership");
      expect(calls.slice(-3)).toEqual(["membership", "profile-states", "profile"]);
    });
  });

  describe("sending a reply", () => {
    const chatId = "t1" as ChatId;
    const receipt = {
      status: "sent",
      thread_id: "t1",
      message_id: "m1",
      sender_is_self: true,
      sent_at: "2026-09-09T12:00:00Z",
    };
    const findReplyTarget = async () => ({
      threadId: "t1",
      threadUrl: "https://www.linkedin.com/messaging/thread/t1/",
      participantId: "ACoAAda",
      selfParticipantId: "ACoAAme",
    });

    it("answers the sent message's id and mirrors it", async () => {
      const mirrored: LinkedInMessageInput[] = [];
      const { talker } = talkerOn(
        fakeOpencli(async () => ok([receipt])),
        { findReplyTarget, upsertMessages: async (messages) => void mirrored.push(...messages) },
      );
      expect(await talker.send(chatId, { text: "hi" })).toEqual({ chatId, messageId: "m1" });
      expect(mirrored.map((message) => message.messageId)).toEqual(["m1"]);
    });

    it("rejects the credential when LinkedIn is signed out", async () => {
      const { talker } = talkerOn(
        fakeOpencli(async () => ({ code: 69, stdout: "", stderr: "AUTH_REQUIRED" })),
        { findReplyTarget },
      );
      await expect(talker.send(chatId, { text: "hi" })).rejects.toBeInstanceOf(CredentialRejected);
    });

    it("says the outcome is unknown when the command was killed", async () => {
      const { talker } = talkerOn(
        fakeOpencli(async () => ({ code: null, stdout: "", stderr: "" })),
        { findReplyTarget },
      );
      await expect(talker.send(chatId, { text: "hi" })).rejects.toThrow("Send outcome is unknown");
    });
  });
});

describeMessagingAdapter("linkedin", () => {
  const sent: { to: string; text: string }[] = [];
  const syncSink = {
    findReplyTarget: async () => ({
      threadId: "t1",
      threadUrl: "https://www.linkedin.com/messaging/thread/t1/",
      participantId: "ACoAAda",
      selfParticipantId: "ACoAAme",
    }),
    getThreadCursors: async () => new Map(),
    upsertThreads: async () => {},
    upsertMessages: async () => {},
  } as unknown as LinkedInSyncSink;
  const deps: LinkedInDescriptorDeps = {
    syncSinkOf: () => syncSink,
    minIntervalMs: 60_000,
    maxIntervalMs: 60_000,
    grants: async () => [],
    browsers: sharedBrowser(
      fakeOpencli(async (args) => {
        if (args[1] === "inbox") return ok([]);
        const text = args.find((arg) => arg === "hello");
        if (text) sent.push({ to: "t1", text });
        return ok([
          {
            status: "sent",
            thread_id: "t1",
            message_id: "m1",
            sender_is_self: true,
            sent_at: "2026-09-09T12:00:00Z",
          },
        ]);
      }),
    ),
  };
  return {
    descriptor: createLinkedInDescriptor(deps),
    messaging: linkedinMessaging(deps),
    credential: cred,
    profile: { plainId: "12345", publicId: "ada" },
    chatId: "t1" as ChatId,
    sent: () => sent,
  };
});
