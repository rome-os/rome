// Until the last hook moves, GitHub can still post to the bare mailbox or to
// /apps/connector[/github]. The named paths for other services take priority.
import { headerOf, type MailboxAnswer, type MailboxDelivery } from "../mailbox.js";

type Request = MailboxDelivery & { method: string };
type Ingress = { receive(request: Request, signal: AbortSignal): Promise<MailboxAnswer> };

export function isLegacyGithub(headers: Record<string, string>): boolean {
  return (
    headerOf(headers, "x-rome-mail-source") !== "agentmail" &&
    Boolean(headerOf(headers, "x-github-event"))
  );
}

export function connectorMailbox<T extends Request>(
  github: Ingress,
  fallback: { receive(request: T, signal: AbortSignal): Promise<MailboxAnswer> } | null,
) {
  return {
    async receive(request: T, signal: AbortSignal): Promise<MailboxAnswer> {
      // The live app registration can disappear before the drain reloads.
      if (!fallback) return "rejected";
      const path = request.path ?? [];
      if (
        (path.length === 1 && path[0] === "github") ||
        (!path.length && isLegacyGithub(request.headers))
      ) {
        return github.receive({ ...request, path: [] }, signal);
      }
      return fallback.receive(request, signal);
    },
  };
}
