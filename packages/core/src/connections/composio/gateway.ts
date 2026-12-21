// Rome Cloud's Composio gateway (amantru/rome-cloud docs/composio-gateway.md):
// the one holder of Rome's Composio project key. Every call is signed with this
// instance's Rome Cloud token, and the gateway acts as this instance's own
// Composio user.

import { cloudBearer } from "../../instance/instance-identity.js";

/** A call the gateway refused or could not make: its status and error code. */
export class ComposioGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Rome's Composio service answered ${status} ${code}.`);
    this.name = "ComposioGatewayError";
  }
}

/** This Rome has no Rome Cloud token, so it cannot reach the gateway. */
export class RomeCloudUnlinkedError extends Error {
  constructor() {
    super("This Rome is not connected to Rome Cloud, which connects this service.");
    this.name = "RomeCloudUnlinkedError";
  }
}

export interface ComposioGateway {
  call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T>;
}

/** Each call gets this long; a tool run can take a while upstream. */
const CALL_TIMEOUT_MS = 60_000;

export function composioGateway(
  origin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  bearer: () => Promise<string | null> = cloudBearer,
): ComposioGateway {
  const base = new URL(origin).origin;
  return {
    async call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
      const token = await bearer();
      if (!token) throw new RomeCloudUnlinkedError();
      const response = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const text = await response.text();
      if (!response.ok) {
        let code = `http_${response.status}`;
        try {
          const error = (JSON.parse(text) as { error?: unknown }).error;
          if (typeof error === "string") code = error;
        } catch {}
        throw new ComposioGatewayError(response.status, code);
      }
      return JSON.parse(text) as T;
    },
  };
}
