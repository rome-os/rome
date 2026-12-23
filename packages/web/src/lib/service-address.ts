/** The part of a service's address that may be shown, as the rest can hold a key. */
export function hostOfAddress(address: string): string | null {
  // Rome adds the https:// that a pasted address lacks.
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  return (URL.canParse(url) && new URL(url).host) || null;
}

/** The host a search names when it is a service's address pasted where names go,
 *  such as `https://mcp.example.com/mcp` or `mcp.example.com`. */
export function hostInSearch(search: string): string | null {
  return /^(https?:\/\/\S+|[^\s/:@]+\.[a-z]{2,}(:\d+)?(\/\S*)?)$/i.test(search)
    ? hostOfAddress(search)
    : null;
}
