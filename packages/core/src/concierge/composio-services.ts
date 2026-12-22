// The services Composio connects, as the Concierge lists them beside Rome's
// own connections. The wiring gives this module Composio's catalog and
// accounts, since the Concierge never imports composio/.

import type {
  ComposioAccountsSource,
  ComposioServiceSource,
} from "@rome/api-types/connection-kind-entries";
import { createLogger } from "../logger.js";
import type { ProviderService } from "./connectors.js";

const log = createLogger("composio-services");

/** How old the services a turn's `<connections>` header lists may be before it starts a read. */
const HEADER_TTL_MS = 10 * 60_000;

export type ComposioServices = ReturnType<typeof createComposioServices>;

/** One service with the state of Rome's account there. A working account wins over a leftover one. */
function serviceOf(
  { toolkit, name, glyph }: ComposioServiceSource,
  accounts: readonly { toolkit: string; status: string }[],
): ProviderService {
  const mine = accounts.filter((account) => account.toolkit === toolkit);
  const working = mine.some((account) => account.status.toUpperCase() === "ACTIVE");
  return {
    service: toolkit,
    label: name,
    glyph,
    state: working ? "working" : mine.length > 0 ? "broken" : null,
    connect: working
      ? null
      : {
          kind: "composio",
          method: "POST",
          path: "/api/apps/connector/connectors",
          body: { provider: toolkit },
        },
  };
}

export function createComposioServices(composio: {
  services: readonly ComposioServiceSource[];
  accounts(): Promise<ComposioAccountsSource>;
  /** Whether the app that connects and calls the services is on. None is listed while it is off. */
  usable(): boolean;
}) {
  const offered = composio.services.filter((service) => service.usedThroughComposio);
  /** The services of the last read that Composio answered. */
  let last: { at: number; services: ProviderService[] } | null = null;
  const read = async (): Promise<ProviderService[]> => {
    const answer = await composio.accounts();
    const accounts = answer.ready ? answer.accounts : [];
    const services = offered.map((service) => serviceOf(service, accounts));
    last = { at: Date.now(), services };
    return services;
  };
  let refreshing: Promise<unknown> | null = null;
  return {
    /** Every service, read now. None reads as connected when Composio cannot answer. */
    async list(): Promise<ProviderService[]> {
      if (!composio.usable()) return [];
      try {
        return await read();
      } catch (error) {
        log.warn("Composio accounts not read", { error: String(error) });
        return offered.map((service) => serviceOf(service, []));
      }
    },
    /**
     * The connected services, working or broken, of the last read Composio
     * answered, without waiting for it; null before one ends. A read older
     * than ten minutes starts another in the background.
     */
    connected(): ProviderService[] | null {
      if (!composio.usable()) return [];
      if (!refreshing && (!last || Date.now() - last.at >= HEADER_TTL_MS)) {
        refreshing = read()
          .catch((error: unknown) =>
            log.warn("Composio accounts not read", { error: String(error) }),
          )
          .finally(() => {
            refreshing = null;
          });
      }
      return last ? last.services.filter((service) => service.state !== null) : null;
    },
  };
}
