import type { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { GMAIL_OLD_NAMES } from "../gmail/actions.js";
import { GMAIL_TOOLS } from "../gmail/tools.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Actor } from "../types.js";
import { Connectors, type ConnectorsDeps } from "./connectors.js";
import { registerOldNames } from "./old-names.js";

/** Connectors over one Gmail account that `act` stands for. */
export async function oneGmail(
  actions: ActionRegistryImpl,
  {
    act,
    scopes = [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    claimApproval = async () => true,
    account = "guardian@example.com",
    connected = () => true,
  }: {
    act: Pick<Actor, "callTool"> | null;
    scopes?: string[];
    claimApproval?: ConnectorsDeps["claimApproval"];
    account?: string;
    connected?: () => boolean;
  },
): Promise<Connectors> {
  const connection = {
    id: "google-1",
    connectionKind: "google",
    state: () => (act ? "working" : "broken"),
    act,
  };
  const connectors = new Connectors({
    registry: {
      all: () => (connected() ? [connection] : []),
      getDescriptor: () => ({
        label: "Gmail",
        reviveProfile: () => ({ email: account }),
        capabilities: { actor: { tools: () => GMAIL_TOOLS } },
      }),
      grantOf: async () => ({ profile: { scopes } }),
    } as unknown as ConnectionRegistry,
    actions,
    names: { claim: () => "gmail", releaseExcept: () => {} },
    publish: () => {},
    claimApproval,
  });
  registerOldNames(
    actions,
    connectors,
    GMAIL_OLD_NAMES.map((old) => ({ ...old, tools: GMAIL_TOOLS })),
  );
  await connectors.sync();
  return connectors;
}
