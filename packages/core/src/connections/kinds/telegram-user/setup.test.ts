// The Telegram user-account setup, driven through the real
// SetupSession runtime with an injected login-handle fake (no GramJS, no
// network).
//
// Seams under test:
//   1. makeTelegramUserSetup's coroutine — prompt(apiId/apiHash/phone) →
//      send-code → prompt(code) → optional prompt(2FA password) with the
//      wrong-password re-prompt loop → terminal grant of the serialized
//      session material + identity profile — observed via the session's
//      poll-able state and the single commit call.
//   2. Re-prompt loops: an invalid credential entry, a bad phone code, and a
//      wrong 2FA password each re-render the same form carrying the error.
//   3. Zero-durable-state teardown: cancel stops the login client and never
//      commits.
//   4. Discovery/re-attach: an in-flight login is reported as the grant's active
//      setup through the generic SetupManager surface.

import { Effect } from "effect";
import { describe, expect, it, rs } from "@rstest/core";
import {
  TelegramUserAuthError,
  type TelegramUserLogin,
  type TelegramUserLoginOutcome,
  type TelegramUserSettings,
} from "./telegram-user.js";
import { SetupManager, type SetupRegistry } from "../../setup/manager.js";
import { SetupSession } from "../../setup/session.js";
import type { SetupGrant } from "../../setup/types.js";
import type { Connection } from "../../types.js";
import {
  makeTelegramUserDescriptor,
  makeTelegramUserSetup,
  telegramUserMaterialFromSettings,
} from "./descriptor.js";

const ACCOUNT: TelegramUserSettings = {
  apiId: 12345,
  apiHash: "hash-secret",
  sessionString: "sess-secret",
  phoneNumber: "+15551234567",
  userId: "42",
  username: "@guardian",
  displayName: "Guardian",
  connectedAt: "2026-07-12T00:00:00.000Z",
};

type LoginStep<A> = Effect.Effect<A, TelegramUserAuthError>;

/** A login client, and `open`, which opens it until its scope closes. */
function makeLoginFake(
  opts: {
    submitCode?: () => LoginStep<TelegramUserLoginOutcome>;
    submitPassword?: (password: string) => LoginStep<TelegramUserSettings>;
  } = {},
) {
  const login = {
    sendCode: rs.fn((_phoneNumber: string) => Effect.succeed({ isCodeViaApp: true })),
    submitCode: rs.fn(
      opts.submitCode ??
        ((): LoginStep<TelegramUserLoginOutcome> =>
          Effect.succeed({ status: "connected", account: ACCOUNT })),
    ),
    submitPassword: rs.fn(
      opts.submitPassword ?? ((): LoginStep<TelegramUserSettings> => Effect.succeed(ACCOUNT)),
    ),
  } satisfies TelegramUserLogin;
  const stop = rs.fn();
  const open = rs.fn((_apiId: number, _apiHash: string) =>
    Effect.acquireRelease(Effect.succeed(login), () => Effect.sync(() => stop())),
  );
  return { ...login, stop, open };
}

const VALID_CREDS = {
  apiId: "12345",
  apiHash: "hash-secret",
  phoneNumber: "+1 (555) 123-4567",
};

/** Wait until the coroutine parks at a prompt whose first field is `name`. After
 *  a `provideInput`, the coroutine first passes through the `person.step`
 *  `presenting` snapshot before it reaches the next prompt, so the next input
 *  must wait for that prompt rather than fire against the transient state. */
async function waitForField(session: SetupSession, name: string): Promise<void> {
  await rs.waitFor(() => {
    const state = session.state;
    if (state.status !== "awaiting-input") throw new Error(`not awaiting input (${state.status})`);
    if (state.form.fields[0]?.name !== name) {
      throw new Error(`awaiting ${state.form.fields[0]?.name}, want ${name}`);
    }
  });
}

describe("makeTelegramUserSetup", () => {
  it("prompts credentials, sends the code, then grants on a code-only login", async () => {
    const login = makeLoginFake();
    const fn = makeTelegramUserSetup({ openLogin: login.open });
    const commit = rs.fn(async (_c: SetupGrant, _s: AbortSignal) => {});
    const session = new SetupSession({ fn, commit });

    await session.started();
    expect(session.state.status).toBe("awaiting-input");
    // The login client only opens once the guardian supplies credentials.
    expect(login.open).not.toHaveBeenCalled();

    await session.provideInput(VALID_CREDS);
    // The phone number is normalized to `+digits` before it reaches the client.
    await rs.waitFor(() => expect(login.sendCode).toHaveBeenCalledWith("+15551234567"));
    expect(login.open).toHaveBeenCalledWith(12345, "hash-secret");
    await rs.waitFor(() => {
      const state = session.state;
      if (state.status !== "awaiting-input") throw new Error("not awaiting the code");
      expect(state.form.fields[0].name).toBe("code");
    });

    await session.provideInput({ code: "12345" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));

    // The login client is stopped BEFORE the grant commit (the registry
    // builds the real Talk from the ledger the moment the credential lands).
    expect(login.stop).toHaveBeenCalledTimes(1);
    expect(login.stop.mock.invocationCallOrder[0]).toBeLessThan(commit.mock.invocationCallOrder[0]);

    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toEqual({
      access: {
        credential: { material: telegramUserMaterialFromSettings(ACCOUNT), expiresAt: "never" },
        account: expect.objectContaining({ id: ACCOUNT.userId, displayName: "Guardian" }),
      },
      summary: {
        title: "Telegram account connected",
        body: ["Guardian is connected and can send and read messages as you."],
      },
    });
  });

  it("prompts for the 2FA password when Telegram requires it, re-prompting on a wrong one", async () => {
    const login = makeLoginFake({
      submitCode: rs.fn(
        (): LoginStep<TelegramUserLoginOutcome> =>
          Effect.succeed({ status: "password_required", passwordHint: "the usual" }),
      ),
    });
    let attempts = 0;
    login.submitPassword.mockImplementation(() => {
      attempts += 1;
      return attempts === 1
        ? Effect.fail(new TelegramUserAuthError("PASSWORD_HASH_INVALID"))
        : Effect.succeed(ACCOUNT);
    });
    const fn = makeTelegramUserSetup({ openLogin: login.open });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });

    await session.started();
    await session.provideInput(VALID_CREDS);
    await waitForField(session, "code");
    await session.provideInput({ code: "12345" });

    // The password prompt is a secret field carrying the hint in its copy.
    await waitForField(session, "password");
    const passwordState = session.state;
    if (passwordState.status !== "awaiting-input") throw new Error("not awaiting the password");
    expect(passwordState.form.fields[0].secret).toBe(true);
    expect(passwordState.form.instructions).toContain("the usual");

    // A wrong password re-prompts, carrying the GramJS error; no commit yet.
    await session.provideInput({ password: "wrong" });
    await rs.waitFor(() => {
      const state = session.state;
      if (state.status !== "awaiting-input") throw new Error("not re-prompting the password");
      expect(state.form.fields[0].name).toBe("password");
      expect(state.error).toBe("PASSWORD_HASH_INVALID");
    });
    expect(commit).not.toHaveBeenCalled();

    await session.provideInput({ password: "correct" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(login.submitPassword).toHaveBeenCalledTimes(2);
  });

  it("re-prompts with the error on an invalid phone code", async () => {
    const login = makeLoginFake();
    login.submitCode.mockImplementationOnce(() =>
      Effect.fail(new TelegramUserAuthError("PHONE_CODE_INVALID")),
    );
    const fn = makeTelegramUserSetup({ openLogin: login.open });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });

    await session.started();
    await session.provideInput(VALID_CREDS);
    await waitForField(session, "code");

    await session.provideInput({ code: "00000" });
    await rs.waitFor(() => {
      const state = session.state;
      if (state.status !== "awaiting-input") throw new Error("not re-prompting the code");
      expect(state.form.fields[0].name).toBe("code");
      expect(state.error).toBe("PHONE_CODE_INVALID");
    });
    expect(commit).not.toHaveBeenCalled();

    await session.provideInput({ code: "12345" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("re-prompts with the error on invalid credentials before opening the login client", async () => {
    const login = makeLoginFake();
    const fn = makeTelegramUserSetup({ openLogin: login.open });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();

    const rejected = await session.provideInput({
      apiId: "not-a-number",
      apiHash: "hash-secret",
      phoneNumber: "+15551234567",
    });
    expect(rejected.state.status).toBe("awaiting-input");
    if (rejected.state.status === "awaiting-input") {
      expect(rejected.state.error).toBe("API ID must be a positive integer.");
    }
    expect(login.open).not.toHaveBeenCalled();

    await session.provideInput(VALID_CREDS);
    await rs.waitFor(() => expect(login.open).toHaveBeenCalledTimes(1));
  });

  it("cancel mid-login stops the login client and runs no commit", async () => {
    const login = makeLoginFake();
    const fn = makeTelegramUserSetup({ openLogin: login.open });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });

    await session.started();
    await session.provideInput(VALID_CREDS);
    // Park at the code prompt (the login client is now open).
    await rs.waitFor(() => {
      const state = session.state;
      if (state.status !== "awaiting-input") throw new Error("not awaiting the code");
      expect(state.form.fields[0].name).toBe("code");
    });

    const state = await session.cancel();
    expect(state).toEqual({ status: "cancelled" });
    expect(commit).not.toHaveBeenCalled();
    await rs.waitFor(() => expect(login.stop).toHaveBeenCalled());
  });
});

// Discovery/re-attach is the generic protocol's job: an in-flight login setup
// must be reported as the grant's active setup through the SetupManager.
describe("Telegram-user setup discovery", () => {
  function makeRegistry(): SetupRegistry {
    const descriptor = makeTelegramUserDescriptor({ openLogin: makeLoginFake().open });
    return {
      wholeService: (connectionKind) => (connectionKind === "telegram_user" ? descriptor : null),
      messagingOf: () => null,
      // Never reached in this test: the login parks at the code prompt and never
      // grants. Present only to satisfy SetupRegistry.
      giveGrant: async () => ({ id: "conn-tgu" }) as unknown as Connection,
      heldOf: async () => [],
      inGroup: (_kind, work) => work(),
      admitSetup: async () => ({ admitted: true }),
    };
  }

  it("reports an in-flight login as the session grant's active setup", async () => {
    const manager = new SetupManager({
      registry: makeRegistry(),
    });

    const started = await manager.start({ connectionKind: "telegram_user" });
    expect(started.reattached).toBe(false);
    expect(started.state.status).toBe("awaiting-input");
    expect(manager.activeFor("telegram_user")).toBe(started.cid);

    // Feed the credentials: the setup advances (the login is now in flight) and
    // stays discoverable at its current state.
    await manager.provideInput(started.cid, VALID_CREDS);
    expect(manager.activeFor("telegram_user")).toBe(started.cid);

    // A duplicate start re-attaches instead of spawning a second login client.
    const again = await manager.start({ connectionKind: "telegram_user" });
    expect(again.reattached).toBe(true);
    expect(again.cid).toBe(started.cid);
  });
});
