import { useCallback } from "react";
import { emitSessionsChanged } from "@/lib/session-events";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DefaultModelProvider, ProviderFailureReason } from "@rome/api-types/chat";
import { fetchJson } from "@/lib/fetch-json";
import { canonicalModelSelection, MODEL_CATALOG, modelDisplayName } from "@rome/api-types/models";

export type { DefaultModelProvider };

/** The providers the guardian is signed in to, as `/api/ai-tools/default` reports them. */
export type SignedInProviders = Record<DefaultModelProvider, boolean>;

/** The guardian's default provider and the providers it can be. docs/domains/agents.md#default-provider */
export interface DefaultProviderState {
  provider: DefaultModelProvider | null;
  signedIn: SignedInProviders;
  /** Left when the default was removed and another provider took its place. */
  note?: { from: DefaultModelProvider; to: DefaultModelProvider; at: string };
  /** How many chats follow the default, which a change of default can move. */
  followingChats?: number;
  /** Rome credits could run chats once no AI account is logged in. */
  romeCreditsUsable?: boolean;
  /** The model a new chat on Auto runs now, or null when Rome cannot name it. */
  autoModel?: string | null;
}

/** One provider that stopped working while unattended chats waited on it. */
export interface ProviderOutage {
  id: string;
  provider: DefaultModelProvider;
  reason: ProviderFailureReason;
  until?: string;
  chatIds: string[];
  since: string;
}

const DEFAULT_PROVIDER_QUERY_KEY = ["ai-tools", "default"] as const;
const PROVIDER_OUTAGES_QUERY_KEY = ["ai-tools", "provider-outages"] as const;

/** The default provider and signed-in providers; null where the instance has none. */
export function useDefaultProvider() {
  return useQuery<DefaultProviderState | null>({
    queryKey: DEFAULT_PROVIDER_QUERY_KEY,
    staleTime: 30_000,
    queryFn: async ({ signal }) =>
      (
        await fetchJson<{ defaultProvider: DefaultProviderState | null }>("/api/ai-tools/default", {
          signal,
          fallback: "Failed to load the default provider",
        })
      ).defaultProvider,
  });
}

/** Read the default provider again, after a sign-in or sign-out changed what it can be. */
export function useInvalidateDefaultProvider() {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: DEFAULT_PROVIDER_QUERY_KEY }), [qc]);
}

/**
 * Makes `provider` the default. With `moveExisting` false, the chats that
 * follow the default stay on the provider they run on.
 */
export function useSetDefaultProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { provider: DefaultModelProvider; moveExisting: boolean }) =>
      fetchJson<{ defaultProvider: DefaultProviderState | null }>("/api/ai-tools/default", {
        method: "PUT",
        json: input,
        fallback: "Failed to change the default provider",
      }),
    onSuccess: (data) => {
      qc.setQueryData(DEFAULT_PROVIDER_QUERY_KEY, data.defaultProvider);
      void qc.invalidateQueries({ queryKey: PROVIDER_OUTAGES_QUERY_KEY });
      // "Only new chats" pins the open chats: they read themselves again.
      emitSessionsChanged();
    },
  });
}

export function useDismissDefaultProviderNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      fetchJson<{ defaultProvider: DefaultProviderState | null }>("/api/ai-tools/default/note", {
        method: "DELETE",
        fallback: "Failed to dismiss the note",
      }),
    onSuccess: (data) => qc.setQueryData(DEFAULT_PROVIDER_QUERY_KEY, data.defaultProvider),
  });
}

/**
 * What a failure card's or an outage notice's button asks for: move to another
 * provider (and with `makeDefault`, make it the default), or to another model
 * on the same provider.
 */
export type ProviderSwitch =
  | {
      kind: "provider";
      provider: DefaultModelProvider;
      makeDefault: boolean;
      /** With `makeDefault`: other chats move too, as Settings' "Move existing chats too". */
      moveExisting?: boolean;
    }
  | { kind: "model"; selection: string };

/**
 * A card's switch, for the card in message `messageId`: the chat moves, and
 * the stopped turn runs again at once. The server rewrites the card's message
 * in place when the turn starts.
 */
export function switchProviderFailure(messageId: string, change: ProviderSwitch): Promise<unknown> {
  return fetchJson(`/api/ai-tools/provider-failures/${encodeURIComponent(messageId)}/switch`, {
    method: "POST",
    json: change,
    fallback: "Failed to switch",
  });
}

/** A quota card's [Continue]: the stopped turn runs again at once, where it ran. */
export function continueProviderFailure(messageId: string): Promise<unknown> {
  return fetchJson(`/api/ai-tools/provider-failures/${encodeURIComponent(messageId)}/continue`, {
    method: "POST",
    fallback: "Failed to continue",
  });
}

/** The open provider outages. A resolved outage is absent. */
export function useProviderOutages() {
  return useQuery<ProviderOutage[]>({
    queryKey: PROVIDER_OUTAGES_QUERY_KEY,
    staleTime: 30_000,
    queryFn: async ({ signal }) =>
      (
        await fetchJson<{ outages: ProviderOutage[] }>("/api/ai-tools/provider-outages", {
          signal,
          fallback: "Failed to load provider outages",
        })
      ).outages,
  });
}

/**
 * The name of the model a chat on Auto runs: the one Rome stored for the
 * chat, such as a task chat's strength, while it is on the provider the
 * default runs now; else the one the default runs. Null when Rome cannot
 * name the default's model.
 *
 * Known limit: right after the default moves to another provider, a chat
 * with a stored model names the default's model until its next turn picks
 * the replacement.
 */
export function useAutoModelName(followedSelection?: string | null): string | null {
  const { data } = useDefaultProvider();
  const autoModel = data?.autoModel;
  if (!autoModel) return null;
  const stored = canonicalModelSelection(followedSelection);
  const storedEntry = stored ? MODEL_CATALOG.find((entry) => entry.id === stored) : undefined;
  const autoEntry = MODEL_CATALOG.find((entry) => entry.modelId === autoModel);
  if (storedEntry && storedEntry.providerId === autoEntry?.providerId) return storedEntry.name;
  return modelDisplayName(autoModel);
}

/** Signed-in providers, or null while the answer is unknown. */
export function useSignedInProviders(): SignedInProviders | null {
  const { data } = useDefaultProvider();
  return data?.signedIn ?? null;
}
