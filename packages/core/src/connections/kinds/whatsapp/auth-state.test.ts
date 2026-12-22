// The custom Baileys auth state (in-memory record + write-through). Baileys' BufferJSON / initAuthCreds / proto are pure JS (no
// native deps), so this runs on the host.

import { BufferJSON, initAuthCreds } from "@whiskeysockets/baileys";
import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { createWhatsAppAuthState, type WhatsAppAuthMaterial } from "./auth-state.js";
import { WhatsAppSessionUnsaved } from "./errors.js";
import { whatsappRuntime } from "./run.js";

/** A macrotask flush so the microtask-debounced persist settles. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createWhatsAppAuthState", () => {
  it("starts from initAuthCreds() when there is no material", async () => {
    const writes: WhatsAppAuthMaterial[] = [];
    const auth = createWhatsAppAuthState(null, (m) => Effect.sync(() => void writes.push(m)));
    const fresh = initAuthCreds();
    // Same shape as a freshly-linked device (a real registrationId, no keys).
    expect(typeof auth.state.creds.registrationId).toBe("number");
    expect(Object.keys(fresh)).toEqual(expect.arrayContaining(Object.keys(auth.state.creds)));
    expect(JSON.parse(auth.serialize().keys)).toEqual({});
  });

  it("round-trips serialized material back into an identical live state", async () => {
    const first = createWhatsAppAuthState(null, () => Effect.void);
    // Seed a key with a binary (Uint8Array) field — the BufferJSON case.
    const sessionBytes = new Uint8Array([1, 2, 3, 250, 255]);
    await first.state.keys.set({ session: { "user@s.whatsapp.net": sessionBytes } });
    const material = first.serialize();

    // Rehydrate a brand-new state from the serialized material.
    const second = createWhatsAppAuthState(material, () => Effect.void);
    expect(second.state.creds.registrationId).toBe(first.state.creds.registrationId);

    const got = await second.state.keys.get("session", ["user@s.whatsapp.net"]);
    // Uint8Array survived as a Buffer with byte-for-byte fidelity.
    expect(Buffer.isBuffer(got["user@s.whatsapp.net"])).toBe(true);
    expect(Buffer.from(got["user@s.whatsapp.net"])).toEqual(Buffer.from(sessionBytes));
  });

  it("preserves Uint8Array fidelity through the full serialize round-trip", () => {
    const auth = createWhatsAppAuthState(null, () => Effect.void);
    const material = auth.serialize();
    // noiseKey.private is a Uint8Array in fresh creds; it must revive as a Buffer.
    const revived = JSON.parse(material.creds, BufferJSON.reviver);
    expect(Buffer.isBuffer(revived.noiseKey.private)).toBe(true);
    expect(Buffer.from(revived.noiseKey.private)).toEqual(
      Buffer.from(auth.state.creds.noiseKey.private),
    );
  });

  it("write-throughs the MERGED material on a keys.set (debounced to one write)", async () => {
    const writes: WhatsAppAuthMaterial[] = [];
    const auth = createWhatsAppAuthState(null, (m) => Effect.sync(() => void writes.push(m)));

    // A burst of rotations within one tick (Baileys does not await between
    // them) coalesces to a single persist call…
    void auth.state.keys.set({ "pre-key": { "1": { public: new Uint8Array([9]) } as never } });
    void auth.state.keys.set({ session: { a: new Uint8Array([7]) } });
    whatsappRuntime.runFork(auth.save);
    await flush();

    expect(writes).toHaveLength(1);
    // …carrying the LATEST merged keys (both categories present).
    const persistedKeys = JSON.parse(writes[0].keys);
    expect(Object.keys(persistedKeys).sort()).toEqual(["pre-key", "session"]);
    expect(persistedKeys.session.a).toBeTruthy();
  });

  it("deletes a key when set to null (Baileys' removal signal)", async () => {
    const auth = createWhatsAppAuthState(null, () => Effect.void);
    await auth.state.keys.set({ session: { gone: new Uint8Array([1]) } });
    await auth.state.keys.set({ session: { gone: null } });
    const got = await auth.state.keys.get("session", ["gone"]);
    expect(got.gone).toBeUndefined();
    expect(JSON.parse(auth.serialize().keys).session).toEqual({});
  });

  it("flush() persists the final rotation with no loss (stop safety)", async () => {
    const writes: WhatsAppAuthMaterial[] = [];
    const auth = createWhatsAppAuthState(null, (m) => Effect.sync(() => void writes.push(m)));

    // A rotation lands, then we flush immediately (as stop() does) BEFORE the
    // debounce microtask would have fired on its own.
    await auth.state.keys.set({ session: { final: new Uint8Array([42]) } });
    await whatsappRuntime.runPromise(auth.flush);

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[writes.length - 1].keys).session.final).toBeTruthy();
  });

  it("flush() with no pending write is a harmless no-op", async () => {
    const auth = createWhatsAppAuthState(null, () => Effect.void);
    await expect(whatsappRuntime.runPromise(auth.flush)).resolves.toBeUndefined();
  });

  it("saves one at a time, so an older save never lands after a newer one", async () => {
    const landed: string[] = [];
    let waitMs = 20;
    const auth = createWhatsAppAuthState(null, (m) => {
      const wait = waitMs;
      waitMs = 0;
      return Effect.andThen(
        Effect.sleep(wait),
        Effect.sync(() => void landed.push(Object.keys(JSON.parse(m.keys).session).join())),
      );
    });
    const first = auth.state.keys.set({ session: { a: new Uint8Array([1]) } });
    await flush();
    const second = auth.state.keys.set({ session: { b: new Uint8Array([2]) } });
    await Promise.all([first, second]);

    expect(landed).toEqual(["a", "a,b"]);
  });

  it("carries a change whose save failed in the next save", async () => {
    const writes: WhatsAppAuthMaterial[] = [];
    let down = true;
    const auth = createWhatsAppAuthState(null, (m) =>
      down
        ? new WhatsAppSessionUnsaved({ message: "database is locked", cause: null })
        : Effect.sync(() => void writes.push(m)),
    );
    await expect(
      auth.state.keys.set({ session: { a: new Uint8Array([1]) } }),
    ).rejects.toMatchObject({ _tag: "WhatsAppSessionUnsaved" });
    down = false;
    await whatsappRuntime.runPromise(auth.flush);

    expect(JSON.parse(writes[0]!.keys).session.a).toBeTruthy();
  });

  it("fails only the change whose own save failed", async () => {
    const land: Array<(outcome: "saved" | "failed") => void> = [];
    const auth = createWhatsAppAuthState(null, () =>
      Effect.callback((resume) => {
        land.push((outcome) =>
          resume(
            outcome === "saved"
              ? Effect.void
              : Effect.fail(new WhatsAppSessionUnsaved({ message: "disk full", cause: null })),
          ),
        );
      }),
    );
    const first = auth.state.keys.set({ session: { a: new Uint8Array([1]) } });
    await flush();
    const second = auth.state.keys.set({ session: { b: new Uint8Array([2]) } });
    const secondFailed = expect(second).rejects.toMatchObject({ message: "disk full" });
    land[0]!("saved");
    await expect(first).resolves.toBeUndefined();
    await flush();
    land[1]!("failed");
    await secondFailed;
  });
});
