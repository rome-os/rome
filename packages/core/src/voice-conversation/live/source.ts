import { WebSocket } from "ws";
import { usesOmnio } from "./mode.js";
import type { SettingsRepository } from "../../db/repositories/settings.js";
import type { RomeCloudCaller } from "../../voice-input/rome-cloud-session.js";

export const CLEANUP_SETTING = "voiceMode.pendingDeletion";
const path = "/v1/voice-live/sessions";
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(id);
export interface LiveSource {
  /** Resolve only after interaction_ready. Refusal or a timed out handshake returns null. */
  open(owner: string, resume?: boolean): Promise<WebSocket | null>;
}

export function liveSource(
  access: () => RomeCloudCaller | null,
  settings: Pick<SettingsRepository, "get" | "update">,
): LiveSource {
  const active = new Set<string>();
  async function request(method: string, id?: string) {
    const caller = access();
    const bearer = await caller?.bearer();
    if (!caller || !bearer) throw new Error("Cloud unavailable");
    return fetch(new URL(id ? path + "/" + id : path, caller.origin), {
      method,
      redirect: "error",
      headers: { Authorization: "Bearer " + bearer },
      signal: AbortSignal.timeout(method === "DELETE" ? 14000 : 6500),
    });
  }
  const ids = (stored: unknown) => (Array.isArray(stored) ? stored.filter(validId) : []);
  async function remove(id: string) {
    try {
      if ((await request("DELETE", id)).ok)
        settings.update(CLEANUP_SETTING, (stored) => ids(stored).filter((item) => item !== id));
    } catch {
      /* Retain the id for the next call. */
    }
  }
  return {
    async open(owner: string, resume?: boolean) {
      const pending = ids(await settings.get(CLEANUP_SETTING));
      const batch = pending.filter((id) => !active.has(id)).slice(0, 5);
      if (pending.length > 5 && batch.length) {
        settings.update(CLEANUP_SETTING, (stored) => {
          const current = ids(stored);
          return [
            ...current.filter((id) => !batch.includes(id)),
            ...current.filter((id) => batch.includes(id)),
          ];
        });
      }
      for (const id of batch) void remove(id);
      if (!(resume ?? (await usesOmnio(settings, owner)))) return null;
      const response = await request("POST");
      if (!response.ok) return null;
      const { id, url, token } = await response.json();
      if (!validId(id)) return null;
      let socket: WebSocket;
      try {
        settings.update(CLEANUP_SETTING, (stored) => [...ids(stored), id]);
        if (
          typeof url !== "string" ||
          new URL(url).origin !== "wss://interactions-rt.soniox.com" ||
          typeof token !== "string" ||
          !token
        )
          throw new Error("Invalid session");
        socket = new WebSocket(url, {
          headers: { Authorization: "Bearer " + token },
          handshakeTimeout: 5000,
          maxPayload: 4 * 1024 * 1024,
        });
      } catch {
        void remove(id);
        return null;
      }
      active.add(id);
      socket.once("close", () => {
        active.delete(id);
        void remove(id);
      });
      return await new Promise<WebSocket | null>((resolve) => {
        const timer = setTimeout(fail, 6000);
        function fail() {
          clearTimeout(timer);
          socket.terminate();
          resolve(null);
        }
        socket.on("error", fail);
        socket.once("close", () => {
          clearTimeout(timer);
          resolve(null);
        });
        socket.once("message", (data) => {
          clearTimeout(timer);
          try {
            const message = JSON.parse(data.toString());
            if (message.type === "interaction_ready" && message.interaction_id === id) {
              resolve(socket);
              return;
            }
          } catch {
            /* Invalid handshake. */
          }
          fail();
        });
      });
    },
  };
}
