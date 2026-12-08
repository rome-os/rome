/**
 * The dashboard origin a setup start asks the OAuth callback to return to,
 * kept only when it is the origin the browser itself sent with the request.
 * So a start can name no address but the page it was made on. The return leg
 * lands on the instance's public origin; when the guardian started elsewhere
 * (127.0.0.1, a LAN address), the callback sends them back here.
 */
export function returnOriginOf(
  sentOrigin: string | null | undefined,
  value: unknown,
): string | undefined {
  if (typeof value !== "string" || !sentOrigin) return undefined;
  try {
    const origin = new URL(sentOrigin).origin;
    return origin !== "null" && origin === value ? origin : undefined;
  } catch {
    return undefined;
  }
}
