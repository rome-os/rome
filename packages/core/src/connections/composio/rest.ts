// The Composio calls of `ComposioApi`, over Composio's REST client. Ported
// from the Connector app's `ComposioClient`, which keeps its own copy.

import { Composio } from "@composio/client";
import type { ComposioApi, ComposioProject } from "./index.js";
import {
  AliasConflictError,
  isAliasConflict,
  isComposioNotFoundError,
  selectProvisionableAuthScheme,
  selectReusableAuthConfig,
} from "./managed-accounts.js";

const BASE_URL = "https://backend.composio.dev";

/**
 * A key the CLI saves for a person (`uak_`) goes on its own header; a
 * project's key (`ak_`) on `x-api-key`. Each is refused on the other's.
 *
 * A person's key reaches every project of their Composio account, so it names
 * the project the Connector app pinned; with none named, Composio uses its
 * default one. A project's key reaches only its own project.
 */
function headersFor(apiKey: string, project: ComposioProject | null): Record<string, string> {
  if (!apiKey.startsWith("uak_")) return { "x-api-key": apiKey };
  return {
    "x-user-api-key": apiKey,
    ...(project ? { "x-org-id": project.orgId, "x-project-id": project.projectId } : {}),
  };
}

/** Two connects of one service at once share one lookup, so they make one
 *  sign-in setup. Keyed by key and project too, so a lookup never answers for
 *  another one. */
const ensuring = new Map<string, Promise<string>>();

export function composioRestApi(apiKey: string, project: ComposioProject | null): ComposioApi {
  const rest = new Composio({
    apiKey: null,
    baseURL: BASE_URL,
    defaultHeaders: headersFor(apiKey, project),
  });

  type Query = Parameters<typeof rest.connectedAccounts.list>[0];
  /** Every page of the connected accounts `query` names. */
  async function allAccounts(query: Query) {
    const items = [];
    let cursor: string | null | undefined;
    do {
      const page = await rest.connectedAccounts.list({ ...query, ...(cursor ? { cursor } : {}) });
      items.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    return items;
  }

  async function ensureAuthConfig(toolkit: string): Promise<string> {
    const existing = await rest.authConfigs.list({ toolkit_slug: toolkit });
    const reusable = selectReusableAuthConfig(existing.items, toolkit);
    if (reusable) return reusable;
    const info = await rest.toolkits.retrieve(toolkit);
    if (info.composio_managed_auth_schemes?.[0]) {
      const created = await rest.authConfigs.create({
        toolkit: { slug: toolkit },
        auth_config: { type: "use_composio_managed_auth" },
      });
      return created.auth_config.id;
    }
    const authScheme = selectProvisionableAuthScheme(info.auth_config_details);
    if (!authScheme) {
      throw new Error(
        `Composio offers no way for Rome to connect ${info.name}. Set one up for it in Composio first.`,
      );
    }
    const created = await rest.authConfigs.create({
      toolkit: { slug: toolkit },
      auth_config: {
        type: "use_custom_auth",
        authScheme,
        name: `Rome ${info.name} ${authScheme === "API_KEY" ? "API key" : "OAuth"}`,
      },
    });
    return created.auth_config.id;
  }

  return {
    async listAccounts(userId) {
      return allAccounts({ user_ids: [userId] });
    },
    async listByToolkit(userId, toolkit) {
      const items = await allAccounts({ user_ids: [userId], toolkit_slugs: [toolkit] });
      return items.map((item) => ({
        id: item.id,
        alias: item.alias ?? null,
        status: item.status,
      }));
    },
    async deleteAccount(id) {
      try {
        await rest.connectedAccounts.delete(id);
      } catch (err) {
        if (!isComposioNotFoundError(err)) throw err;
      }
    },
    async createLink({ userId, authConfigId, alias, callbackUrl }) {
      try {
        const link = await rest.link.create({
          auth_config_id: authConfigId,
          user_id: userId,
          alias,
          callback_url: callbackUrl,
        });
        return { redirectUrl: link.redirect_url };
      } catch (err) {
        if (isAliasConflict(err)) throw new AliasConflictError();
        throw err;
      }
    },
    async ensureAuthConfig(toolkit) {
      const key = `${apiKey}|${project?.projectId ?? ""}|${toolkit.toLowerCase()}`;
      const running = ensuring.get(key);
      if (running) return running;
      const work = ensureAuthConfig(toolkit).finally(() => ensuring.delete(key));
      ensuring.set(key, work);
      return work;
    },
  };
}
