// Where Rome listens, as a service's page shows it. Vocabulary:
// docs/design/connections.md, "Space".

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ListedSpace, SpaceListening, SpacesPage } from "@rome/api-types/spaces";
import type { ApiConnection } from "@/lib/connections-api";
import { fetchJson } from "@/lib/fetch-json";

const SPACES_KEY = ["spaces"] as const;

/** Discord's direct messages, which are one space beside its servers. */
export const DIRECT_MESSAGES = "direct";

/** The spaces of one account. */
export interface AccountSpaces {
  /** The account itself, where its app does not divide it. */
  whole: ListedSpace | null;
  /** The parts of an account its app divides, as the page lists them. */
  places: ListedSpace[];
  /** Whether only those that are off could be listed. */
  partial: boolean;
}

/** Whether `connection` is an account of Rome's own, the only ones with spaces. */
export const hasSpaces = (connection: ApiConnection | undefined): boolean =>
  connection?.link === "own_account";

/** The spaces of all accounts, read again when one of `connections` changes. */
export function useSpaces(connections: readonly ApiConnection[]) {
  const own = connections.filter(hasSpaces);
  return useQuery({
    queryKey: [...SPACES_KEY, own.map(({ id, state }) => `${id}:${state}`).join()],
    queryFn: () => fetchJson<SpacesPage>("/api/spaces", { fallback: "" }),
    enabled: own.some(({ id }) => id !== null),
    placeholderData: (previous) => previous,
    // Discord's servers come from the bot all Romes share, so a tab switch must not
    // ask for them. Coming back from Discord's own page does (`AddToServer`).
    refetchOnWindowFocus: false,
  });
}

export function useRereadSpaces(): () => Promise<void> {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: SPACES_KEY });
}

/** Turns a space on or off, and shows it once Rome has taken it. */
export function useSetListening() {
  const client = useQueryClient();
  const reread = useRereadSpaces();
  return useMutation({
    mutationFn: (change: SpaceListening) =>
      fetchJson<SpaceListening>("/api/spaces", { method: "PATCH", json: change, fallback: "" }),
    onSuccess: (_answer, change) => {
      client.setQueriesData<SpacesPage>(
        { queryKey: SPACES_KEY },
        (page) =>
          page && {
            ...page,
            spaces: page.spaces.map((space) =>
              isSame(space, change) ? { ...space, listening: change.listening } : space,
            ),
          },
      );
    },
    // Not awaited: the read waits for every app, and one that hangs must not hold
    // the switch of another.
    onSettled: () => void reread(),
  });
}

const isSame = (a: Omit<SpaceListening, "listening">, b: Omit<SpaceListening, "listening">) =>
  a.id === b.id && a.account.id === b.account.id && a.account.platform === b.account.platform;

/** What `page` says of the account behind `connection`. */
export function spacesOf(page: SpacesPage, connection: ApiConnection): AccountSpaces {
  const { account, id } = connection;
  const spaces = page.spaces.filter((space) =>
    account
      ? space.account.id === account.id && space.account.platform === account.platform
      : space.account.id === id,
  );
  const places = spaces.filter((space) => space.id !== space.account.id);
  return {
    whole: spaces.find((space) => space.id === space.account.id) ?? null,
    places: places.sort(
      (a, b) =>
        Number(b.id === DIRECT_MESSAGES) - Number(a.id === DIRECT_MESSAGES) ||
        Number(a.listening) - Number(b.listening) ||
        (a.name ?? "").localeCompare(b.name ?? ""),
    ),
    // `complete` speaks for all accounts together. One that lists a place that is
    // on has said them all.
    partial: !page.complete && !spaces.some((space) => space.listening),
  };
}
