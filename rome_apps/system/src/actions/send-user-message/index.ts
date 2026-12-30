import { createAppLogger, defineAction, getCurrentActionContext, z } from "@rome-os/app-runtime";
import type { Action, ActionConfig, ActionResult } from "@rome-os/app-runtime";
import type { SendUserMessageOutput } from "./types.js";
export type { SendUserMessageOutput } from "./types.js";

const log = createAppLogger("send-user-message");

// Only the loopback listener accepts the source attribution. The
// turn actor stays unchanged, independently of who sent the message.
function getInternalApiBaseUrl(): string {
  const port = process.env.INTERNAL_API_PORT?.trim() || "4141";
  return `http://127.0.0.1:${port}`;
}

// A Concierge chat takes its name only as it is created: afterwards a rename is
// a person's own (docs/domains/chats.md#chat-settings), and the first message
// names only an untitled one.
const CONCIERGE_AGENT_NAMES = new Set(["concierge", "core:concierge"]);

export const sendUserMessageInputSchema = z.object({
  text: z
    .string()
    .min(1)
    .describe(
      "The message as webchat composer input " +
        "(markdown; a leading /skill-name invokes that skill, same as typed input).",
    ),
  sessionId: z
    .string()
    .optional()
    .describe(
      "Existing webchat session to continue. The turn runs on that session's own locked " +
        "agent, so `agentName` is ignored. Omit to start a new chat.",
    ),
  agentName: z
    .string()
    .optional()
    .describe(
      'Agent the new chat talks to (default "main"). Only read when `sessionId` is omitted; ' +
        "unknown agent names are rejected.",
    ),
  sessionName: z
    .string()
    .optional()
    .describe(
      "Display name for the new chat. Defaults to a name derived from the message text. " +
        "Only read when `sessionId` is omitted.",
    ),
  projectPath: z
    .string()
    .optional()
    .describe(
      "Path relative to the projects root, e.g. `default` (the default) or `apps/agent-bench`. " +
        "Not an absolute filesystem path or a `/projects/...` URL path. " +
        "Only read when `sessionId` is omitted.",
    ),
});

export type SendUserMessageInput = z.infer<typeof sendUserMessageInputSchema>;

/** Test seam: override the HTTP transport without touching the environment. */
export interface SendUserMessageOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (body && typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Non-JSON body (proxy error page, empty response) — fall through.
  }
  return `HTTP ${res.status}`;
}

const projectCatalogSchema = z.object({
  projects: z.array(
    z.object({
      projectPath: z.string().min(1),
      archivedAt: z.string().nullable().optional(),
    }),
  ),
});

async function readProjectPathHint(fetchImpl: typeof fetch, baseUrl: string): Promise<string> {
  try {
    const res = await fetchImpl(`${baseUrl}/api/chat/projects`);
    if (!res.ok) return "";
    const catalog = projectCatalogSchema.safeParse(await res.json());
    if (!catalog.success) return "";
    const paths = [
      ...new Set([
        "default",
        ...catalog.data.projects
          .filter((project) => project.archivedAt == null)
          .map((project) => project.projectPath),
      ]),
    ];
    const choices = paths.slice(0, 10).join(", ");
    const more = paths.length > 10 ? `, … (+${paths.length - 10} more)` : "";
    return ` Pass projectPath relative to the projects root, one of: ${choices}${more}.`;
  } catch {
    // Suggestions must not hide the session creation error.
    return "";
  }
}

export function createSendUserMessageAction(
  config: ActionConfig,
  options: SendUserMessageOptions = {},
): Action {
  return defineAction({
    config,
    schema: sendUserMessageInputSchema,
    execute: async (input): Promise<ActionResult> => {
      const fetchImpl = options.fetchImpl ?? fetch;
      const baseUrl = options.baseUrl ?? getInternalApiBaseUrl();

      let sessionId = input.sessionId?.trim();
      const createdSession = !sessionId;
      const sessionName = input.sessionName?.trim();
      const agentName = input.agentName?.trim();
      const namedAtCreation = !!agentName && CONCIERGE_AGENT_NAMES.has(agentName);

      if (!sessionId) {
        const projectPath = input.projectPath?.trim();
        const res = await fetchImpl(`${baseUrl}/api/chat/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(agentName ? { agentName } : {}),
            ...(projectPath ? { projectPath } : {}),
            ...(namedAtCreation && sessionName ? { name: sessionName } : {}),
          }),
        });
        if (!res.ok) {
          const detail = await readErrorMessage(res);
          const hint =
            projectPath && res.status === 400 && /project/i.test(detail)
              ? await readProjectPathHint(fetchImpl, baseUrl)
              : "";
          return {
            status: "error",
            error: `Failed to create a webchat session: ${detail}${hint}`,
          };
        }
        const session = (await res.json()) as { id?: unknown };
        if (typeof session.id !== "string" || !session.id) {
          return { status: "error", error: "Webchat session creation returned no session id" };
        }
        sessionId = session.id;
      }

      const context = getCurrentActionContext();
      const res = await fetchImpl(
        `${baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: input.text,
            automatedSource: context?.initiator ?? "unknown",
            automatedActorKind: context?.actorKind ?? "anonymous",
          }),
        },
      );
      if (!res.ok) {
        const detail = await readErrorMessage(res);
        // A session created above is left in place on failure — name it so the
        // caller can retry into it instead of minting another empty chat.
        return {
          status: "error",
          error: createdSession
            ? `Created webchat session ${sessionId} but failed to send the message: ${detail}`
            : `Failed to send the message to webchat session ${sessionId}: ${detail}`,
        };
      }
      const turn = (await res.json()) as { turnId?: unknown };
      const turnId = typeof turn.turnId === "string" ? turn.turnId : "";

      // The first turn on any other fresh session auto-names it from the message text
      // (synchronously, before the turn POST responds), so an explicit name is
      // applied after the turn to stick. Best-effort: the message is already
      // delivered, so a rename failure downgrades to a warning, not an error.
      if (createdSession && sessionName && !namedAtCreation) {
        const renamed = await fetchImpl(
          `${baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/name`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: sessionName }),
          },
        );
        if (!renamed.ok) {
          log.warn("failed to name the created session", {
            sessionId,
            detail: await readErrorMessage(renamed),
          });
        }
      }

      log.info("sent automated webchat message", { sessionId, turnId, createdSession });
      const data: SendUserMessageOutput = { sessionId, turnId, createdSession };
      return { status: "ok", data };
    },
    // Verbatim message text, like summon's prompt: the guardian must see the
    // words that will be sent, not a paraphrase. The raw session
    // UUID stays out of the card (same rule as send_message's threadId).
    preview: ({ text, sessionId, agentName }) => ({
      kind: "generic",
      title: sessionId ? "Continue a webchat conversation" : "Start a webchat conversation",
      summary: text,
      ...(sessionId ? {} : { fields: [{ label: "Agent", value: agentName?.trim() || "main" }] }),
    }),
  });
}

export function createAction(config: ActionConfig): Action {
  return createSendUserMessageAction(config);
}
