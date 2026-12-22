import type { ConnectionRegistry } from "../connections/index.js";
import {
  sourceRecordKey,
  type SourceRecordsRepository,
} from "../db/repositories/source-records.js";

export function collectMailRecord(
  records: SourceRecordsRepository,
  connections: Pick<ConnectionRegistry, "get">,
  source: string,
  account: string,
  event: Record<string, unknown>,
  publishedAt?: Date,
): string | null {
  if (source !== "google" && source !== "microsoft") throw new Error("Unsupported mail source");
  const connectionId = String(event.connectionId ?? "");
  const connection = connections.get(connectionId);
  if (connection.connectionKind !== source || !connection.state())
    throw new Error("Mail connection ended before collection");
  // Published before this connection was made: an earlier connection's mail,
  // whose records went when it was disconnected.
  if (publishedAt && connection.createdAt.getTime() > publishedAt.getTime()) return null;
  const messageId = String(event.messageId ?? "");
  if (!messageId) throw new Error("Mail metadata has no message id");
  records.put({
    source,
    account,
    connectionId,
    messageId,
    threadId: typeof event.threadId === "string" ? event.threadId : null,
    actorName: typeof event.actor === "string" ? event.actor : "",
    subject: typeof event.subject === "string" ? event.subject : "",
    excerpt: typeof event.excerpt === "string" ? event.excerpt : "",
    url: typeof event.url === "string" ? event.url : null,
    byYou: event.byYou === true,
    addressedTo:
      event.addressedTo === "direct" || event.addressedTo === "copy" ? event.addressedTo : "other",
    labels: Array.isArray(event.labels)
      ? event.labels.filter((x): x is string => typeof x === "string")
      : [],
    occurredAt: new Date(
      typeof event.occurredAt === "number" && Number.isFinite(event.occurredAt)
        ? event.occurredAt
        : Date.now(),
    ),
  });
  return sourceRecordKey(connectionId, messageId);
}
