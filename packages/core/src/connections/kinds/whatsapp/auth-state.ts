// A custom Baileys auth state backed by an in-memory record with
// write-through, replacing Baileys' `useMultiFileAuthState`.
//
// Baileys' `AuthenticationState` is `{ creds, keys }`: `creds` is the long-lived
// `AuthenticationCreds` object, `keys` is a `SignalKeyStore` (get/set over a
// category→id→value map that Baileys rotates on almost every frame). The stock
// multi-file store persists `creds` to `creds.json` and every key to its own
// `${category}-${id}.json`, all serialized with Baileys' `BufferJSON` so the
// binary `Uint8Array`/`Buffer` fields survive JSON.
//
// This module keeps the exact same shape in memory and folds the whole state
// into one credential material `{ creds, keys }` (two `BufferJSON` strings) that
// it hands to the capability's own state (`kit.privateState`) on every
// mutation, so a restart rebuilds the identical live socket from it, and a
// last `save` on stop guarantees the final state is never lost.

import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
  proto,
} from "@whiskeysockets/baileys";
import { Effect, Semaphore } from "effect";
import type { SecretRecord } from "../../types.js";
import { requireOnFirstUse } from "../../../lib/require-on-first-use.js";
import type { WhatsAppSessionUnsaved } from "./errors.js";
import { whatsappRuntime } from "./run.js";

// Baileys loads when WhatsApp is first used, not with every boot.
const baileys =
  requireOnFirstUse<typeof import("@whiskeysockets/baileys")>("@whiskeysockets/baileys");

/**
 * The serialized WhatsApp `session` grant material. Both fields are
 * `BufferJSON`-encoded JSON strings so binary key material survives a round trip
 * through the ledger's string-only {@link SecretRecord}.
 *   - `creds`: the `AuthenticationCreds` object.
 *   - `keys`:  the full signal key store as `{ [category]: { [id]: value } }`.
 */
export interface WhatsAppAuthMaterial extends SecretRecord {
  creds: string;
  keys: string;
}

/** A live auth state and how it is kept. */
export interface WhatsAppAuthStateHandle {
  /** The Baileys state to build a socket over. */
  readonly state: AuthenticationState;
  /** Saves the state as it is now, once every save under way has ended. */
  readonly save: Effect.Effect<void, WhatsAppSessionUnsaved>;
  /** Saves until every key change is carried, those made meanwhile included. */
  readonly flush: Effect.Effect<void, WhatsAppSessionUnsaved>;
  /** The current material, freshly serialized. */
  serialize(): WhatsAppAuthMaterial;
}

/** A category→id→value map, the in-memory backing store for the SignalKeyStore. */
type KeyStoreRecord = {
  [C in keyof SignalDataTypeMap]?: { [id: string]: SignalDataTypeMap[C] | null };
};

/**
 * Build a live in-memory auth state from serialized material (or a fresh
 * `initAuthCreds()` when `material` is null — a brand-new pairing).
 *
 * `persist` is the write-through: every `keys.set` and `save` runs it. Saves go
 * one at a time and a burst of key changes within one tick shares one, so the
 * last to land always carries the newest state. A change whose save failed is
 * carried by the next.
 */
export function createWhatsAppAuthState(
  material: WhatsAppAuthMaterial | null,
  persist: (material: WhatsAppAuthMaterial) => Effect.Effect<void, WhatsAppSessionUnsaved>,
): WhatsAppAuthStateHandle {
  const creds: AuthenticationCreds = material
    ? (JSON.parse(material.creds, baileys().BufferJSON.reviver) as AuthenticationCreds)
    : baileys().initAuthCreds();
  const keys: KeyStoreRecord = material
    ? (JSON.parse(material.keys, baileys().BufferJSON.reviver) as KeyStoreRecord)
    : {};

  const serialize = (): WhatsAppAuthMaterial => ({
    creds: JSON.stringify(creds, baileys().BufferJSON.replacer),
    keys: JSON.stringify(keys, baileys().BufferJSON.replacer),
  });

  let changed = false;
  const oneAtATime = Semaphore.makeUnsafe(1);
  const write = oneAtATime.withPermit(
    Effect.suspend(() => {
      if (!changed) return Effect.void;
      changed = false;
      return Effect.tapError(persist(serialize()), () =>
        Effect.sync(() => {
          changed = true;
        }),
      );
    }),
  );
  const save = Effect.suspend(() => {
    changed = true;
    return Effect.andThen(Effect.yieldNow, write);
  });
  // Even with nothing changed, the first write waits for one under way.
  const flush = Effect.gen(function* () {
    do yield* write;
    while (changed);
  });

  const state: AuthenticationState = {
    creds,
    keys: {
      async get(type, ids) {
        const bucket = keys[type] as Record<string, unknown> | undefined;
        const out: Record<string, unknown> = {};
        for (const id of ids) {
          let value = bucket?.[id];
          if (value == null) continue;
          // Mirror useMultiFileAuthState: app-state-sync-key values must be
          // rehydrated back into their proto message wrapper.
          if (type === "app-state-sync-key") {
            value = baileys().proto.Message.AppStateSyncKeyData.fromObject(value as object);
          }
          out[id] = value;
        }
        return out as { [id: string]: SignalDataTypeMap[typeof type] };
      },
      set(data) {
        for (const category of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
          const bucket = ((keys as Record<string, Record<string, unknown>>)[category] ??= {});
          const incoming = data[category] as Record<string, unknown> | undefined;
          if (!incoming) continue;
          for (const id of Object.keys(incoming)) {
            const value = incoming[id];
            if (value == null) {
              delete bucket[id];
            } else {
              bucket[id] = value;
            }
          }
        }
        return whatsappRuntime.runPromise(save);
      },
    },
  };

  return { state, save, flush, serialize };
}
