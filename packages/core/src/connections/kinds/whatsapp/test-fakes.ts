// WhatsApp's side of the connection, for tests.

import type { WASocket } from "@whiskeysockets/baileys";
import { Effect } from "effect";
import type { OpenWhatsAppSocket } from "./socket.js";
import type { WhatsAppSyncSink } from "./whatsapp-sync.js";

export interface FakeWhatsAppSocket {
  user?: { id: string; lid?: string; name?: string };
  ended: boolean;
  readonly sent: Array<{ jid: string; content: Record<string, unknown> }>;
  /** WhatsApp says `payload`: whoever listens for `event` hears it. */
  emit(event: string, payload: unknown): void;
}

/** WhatsApp, handing out a socket each time one is opened. Each socket is
 *  signed in as `user`, or as nobody until a test sets one. */
export function fakeWhatsApp(user?: FakeWhatsAppSocket["user"]) {
  const sockets: FakeWhatsAppSocket[] = [];
  const openSocket: OpenWhatsAppSocket = () =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listeners = new Map<string, Set<(payload: unknown) => void>>();
        const heard = (event: string) => {
          const set = listeners.get(event) ?? new Set();
          listeners.set(event, set);
          return set;
        };
        const socket: FakeWhatsAppSocket = {
          user,
          ended: false,
          sent: [],
          emit: (event, payload) => {
            for (const listener of [...heard(event)]) listener(payload);
          },
        };
        sockets.push(socket);
        return Object.assign(socket, {
          ev: {
            on: (event: string, listener: (payload: unknown) => void) => heard(event).add(listener),
            off: (event: string, listener: (payload: unknown) => void) =>
              heard(event).delete(listener),
          },
          sendMessage: async (jid: string, content: Record<string, unknown>) => {
            socket.sent.push({ jid, content });
            return { key: { id: `sent-${socket.sent.length}` } };
          },
        }) as unknown as WASocket & FakeWhatsAppSocket;
      }),
      (socket) =>
        Effect.sync(() => {
          socket.ended = true;
        }),
    );
  return { openSocket, sockets };
}

/** An address book that keeps nothing. */
export const noSync: WhatsAppSyncSink = {
  async upsertContacts() {},
  async upsertChats() {},
  async upsertMessages() {},
};
