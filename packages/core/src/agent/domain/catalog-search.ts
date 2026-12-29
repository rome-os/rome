// Finding things in a catalog: the regex query an agent searches with, its
// ranking and its limit. Actions, skills and events share them.

const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 25;
export const SEARCH_LIMIT_DESCRIPTION =
  `Optional. Recommended: omit this parameter to use the default of ${DEFAULT_SEARCH_LIMIT}. ` +
  `If provided, use an integer from 1 to ${MAX_SEARCH_LIMIT}.`;

export const SEARCH_QUERY_FORM =
  "The query is a JavaScript regular expression such as disconnect|unlink; matching already " +
  "ignores case, and inline markers such as (?i) are not accepted.";

export function normalizeSearchLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT);
}

function parseRegexQuery(queryText: string): RegExp | null {
  const trimmed = queryText.trim();
  if (!trimmed.startsWith("/") || trimmed.length < 2) {
    return null;
  }

  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0) {
    return null;
  }

  const flags = trimmed.slice(lastSlash + 1);
  if (!/^[dgimsuvy]*$/.test(flags)) {
    return null;
  }

  try {
    return new RegExp(trimmed.slice(1, lastSlash), flags);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid regex query: ${message}. In the /pattern/flags form, case is ignored only ` +
        "with the i flag, as in /disconnect|unlink/i.",
    );
  }
}

function matchesRegex(regex: RegExp, text: string): boolean {
  regex.lastIndex = 0;
  return regex.test(text);
}

function compileSearchRegex(queryText: string): RegExp {
  const explicitRegex = parseRegexQuery(queryText);
  if (explicitRegex) {
    return explicitRegex;
  }

  try {
    return new RegExp(queryText, "i");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid regex query: ${message}. ${SEARCH_QUERY_FORM}`);
  }
}

/** Whether a text matches the query; null for an empty query, which matches everything. */
export function createSearchMatcher(queryText: string): ((text: string) => boolean) | null {
  const trimmed = queryText.trim();
  if (!trimmed) {
    return null;
  }

  const regex = compileSearchRegex(trimmed);
  return (text) => matchesRegex(regex, text);
}

/** The entries whose text matches the query, up to the limit. A match in the name ranks
 *  above one in the description, which ranks above one in the rest. Equals come by name,
 *  and so does everything for an empty query. */
export function searchCatalog<Entry>(
  catalog: readonly Entry[],
  queryText: string,
  limit: number | undefined,
  textOf: (entry: Entry) => { name: string; description: string; rest?: string },
): Entry[] {
  const matches = createSearchMatcher(queryText);
  return catalog
    .map((entry) => ({ entry, ...textOf(entry) }))
    .filter(
      ({ name, description, rest }) =>
        !matches || matches([name, description, rest].filter(Boolean).join(" ")),
    )
    .map(({ entry, name, description }) => ({
      entry,
      name,
      score: (matches?.(name) ? 5 : 0) + (matches?.(description) ? 3 : 0),
    }))
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, normalizeSearchLimit(limit))
    .map(({ entry }) => entry);
}
