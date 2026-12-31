// The WhatsApp setup, driven through the real SetupSession runtime and the
// real adapter over a fake socket (no Baileys connection, no network).
//
// Seams under test:
//   1. makeWhatsAppSetup's coroutine — transient socket → show(each QR) →
//      "paired" wait → terminal grant of the
//      in-memory session material + whatsapp profile — observed via the
//      session's poll-able state and the single commit call.
//   2. Zero-durable-state teardown: cancel/fault ends the transient socket and
//      never commits.
//   3. Discovery (ported from the retired whatsappPairingState() tracker test):
//      an in-flight pairing setup is reported as the grant's active setup
//      through the generic SetupManager surface.

import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { SetupManager, type SetupRegistry } from "../../setup/manager.js";
import { SetupSession } from "../../setup/session.js";
import type { SetupGrant } from "../../setup/types.js";
import type { Connection } from "../../types.js";
import { createWhatsAppDescriptor, makeWhatsAppSetup } from "./descriptor.js";
import { WhatsAppUnavailable } from "./errors.js";
import type { OpenWhatsAppSocket } from "./socket.js";
import { fakeWhatsApp, noSync } from "./test-fakes.js";

const fakeQrDataUrl = async (content: string) => `data:image/png;base64,${content}`;

function presentedView(session: SetupSession) {
  const state = session.state;
  if (state.status !== "presenting") throw new Error(`not presenting: ${state.status}`);
  return state.view;
}

/** A pairing under way, over a fake WhatsApp unless `openSocket` is given. */
async function pairing(openSocket?: OpenWhatsAppSocket) {
  const whatsapp = fakeWhatsApp();
  const commit = rs.fn(async (_grant: SetupGrant, _signal: AbortSignal) => {});
  const session = new SetupSession({
    fn: makeWhatsAppSetup({
      syncSinkOf: () => noSync,
      openSocket: openSocket ?? whatsapp.openSocket,
      makeQrDataUrl: fakeQrDataUrl,
    }),
    commit,
  });
  await session.started();
  return { session, commit, sockets: whatsapp.sockets };
}

describe("makeWhatsAppSetup", () => {
  it("shows each rotating QR, then grants on link", async () => {
    const { session, commit, sockets } = await pairing();
    const [socket] = sockets;
    let endedAtCommit: boolean | undefined;
    commit.mockImplementation(async () => {
      endedAtCommit = socket!.ended;
    });

    // No form: the setup goes straight to a working view while the socket starts.
    expect(presentedView(session).qr).toBeUndefined();

    // Each QR WhatsApp issues is server-rendered into the view as a data URL.
    socket!.emit("connection.update", { qr: "qr-1" });
    await rs.waitFor(() => expect(presentedView(session).qr).toBe("data:image/png;base64,qr-1"));
    expect(presentedView(session).progress).toBe(true);
    expect(presentedView(session).steps?.length).toBeGreaterThan(0);

    socket!.emit("connection.update", { qr: "qr-2" });
    await rs.waitFor(() => expect(presentedView(session).qr).toBe("data:image/png;base64,qr-2"));

    socket!.user = { id: "14155550134:7@s.whatsapp.net" };
    socket!.emit("connection.update", { connection: "open" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));

    // The transient socket ends BEFORE the grant commit (WhatsApp
    // allows one live socket per session; the registry builds the real Talker).
    expect(endedAtCommit).toBe(true);

    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toEqual({
      access: {
        credential: {
          material: { creds: expect.stringContaining("registrationId"), keys: "{}" },
          expiresAt: "never",
        },
        account: { id: "14155550134@s.whatsapp.net", name: "+14155550134", handle: "+14155550134" },
      },
      summary: {
        title: "WhatsApp connected",
        body: ["+14155550134 is linked."],
      },
    });
  });

  it("cancel mid-pairing-wait ends the transient socket and runs no commit", async () => {
    const { session, commit, sockets } = await pairing();

    const state = await session.cancel();
    expect(state).toEqual({ status: "cancelled" });
    expect(commit).not.toHaveBeenCalled();
    await rs.waitFor(() => expect(sockets[0]!.ended).toBe(true));
  });

  it("opens no socket once cancelled while still reaching WhatsApp", async () => {
    const whatsapp = fakeWhatsApp();
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const { session } = await pairing((auth) =>
      Effect.andThen(
        Effect.promise(() => reached),
        whatsapp.openSocket(auth),
      ),
    );

    await session.cancel();
    reach();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(whatsapp.sockets).toHaveLength(0);
  });

  it("fails the setup and ends the socket when WhatsApp rejects the pairing", async () => {
    const { session, commit, sockets } = await pairing();

    sockets[0]!.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    await rs.waitFor(() => expect(session.state.status).toBe("failed"));
    expect(session.state).toMatchObject({
      reason: "WhatsApp rejected the pairing. Start over and try again.",
    });
    expect(commit).not.toHaveBeenCalled();
    expect(sockets[0]!.ended).toBe(true);
  });

  it("fails the setup when no socket can be opened", async () => {
    const { session, commit } = await pairing(() =>
      Effect.fail(new WhatsAppUnavailable({ message: "socket build failed", cause: null })),
    );
    await rs.waitFor(() => expect(session.state.status).toBe("failed"));
    expect(session.state).toMatchObject({ reason: "WhatsApp connection failed during pairing." });
    expect(commit).not.toHaveBeenCalled();
  });
});

// Ported from the retired route-owned tracker test ("reports an active
// first-time pairing attempt"): re-attach/discovery is the generic protocol's
// job now, so an in-flight pairing setup must be reported as the grant's
// active setup.
describe("WhatsApp setup discovery", () => {
  function makeRegistry(): SetupRegistry {
    const descriptor = createWhatsAppDescriptor({
      syncSinkOf: () => noSync,
      openSocket: fakeWhatsApp().openSocket,
    });
    return {
      wholeService: (connectionKind) => (connectionKind === "whatsapp" ? descriptor : null),
      messagingOf: () => null,
      // Never reached: no phone scans the QR in the discovery test,
      // so the setup never grants. Present only to satisfy SetupRegistry.
      giveGrant: async () => ({ id: "conn-wa" }) as unknown as Connection,
      heldOf: async () => [],
      inGroup: (_kind, work) => work(),
      admitSetup: async () => ({ admitted: true }),
    };
  }

  it("reports an in-flight pairing setup as the session grant's active setup", async () => {
    const manager = new SetupManager({
      registry: makeRegistry(),
    });

    const started = await manager.start({ connectionKind: "whatsapp" });
    expect(started.reattached).toBe(false);
    // The pairing attempt is in flight at once, and discoverable at its state.
    expect(manager.activeFor("whatsapp")).toBe(started.cid);
    expect(manager.state(started.cid)?.status).toBe("presenting");

    // A duplicate start re-attaches instead of spawning a second socket.
    const again = await manager.start({ connectionKind: "whatsapp" });
    expect(again.reattached).toBe(true);
    expect(again.cid).toBe(started.cid);
  });
});
