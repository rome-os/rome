import { useQueryClient } from "@tanstack/react-query";
import { ChatBubbleIcon } from "@radix-ui/react-icons";
import { type ComponentProps, createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import type { WidgetEventOutcome } from "@/lib/chat-api";
import type { ApprovalCardStatus } from "@/lib/chat-types";
import type { TaskApprovalOutcome, TaskCard } from "@rome/api-types/chat";
import { ApprovalCard } from "../approval/ApprovalCard";
import { invalidateChatSessions, useChatSession } from "@/hooks/use-chat-sessions";
import { chatStatusTopic, useLiveEvents } from "@/hooks/use-live-events";
import { QuestionCard } from "./QuestionCard";
import { CardBoundary } from "./widget-ui/CardBoundary";
import { WidgetCard } from "./widget-ui/WidgetCard";
import { WidgetHostContext } from "./widget-ui/turn-fields";
import { cardWaits } from "../waiting-task-cards";
import { answerOutcome, approvalOutcome, SettledCard } from "./SettledCard";

const sessionRunningSchema = z.object({ sessionId: z.string(), running: z.boolean() });

/**
 * Whether the card is read where no one is signed in, such as a shared chat's
 * public page. There a task chat shows as a fixed label: its status, its link
 * and its waiting card all read the signed-in API.
 */
export const PublicTaskChatContext = createContext(false);

/**
 * A task chat another agent started on the guardian's behalf. `show` is what
 * the card is: `task`, the task card (its title, live status, Stop and a link
 * that opens it), or `ask`, the task's question or approval alone under a
 * header that opens the task chat. A card from before has none, and shows the
 * task card with its waiting question or approval inside. On a public page,
 * its title alone.
 */
export function TaskChatCard(props: {
  chatId: string;
  title: string;
  isLatestForChat: boolean;
  show?: "task" | "ask";
  /** What the card shows and how it ended, as Rome filled it in when it handed the message out. */
  card?: TaskCard;
}) {
  const { show, ...rest } = props;
  if (useContext(PublicTaskChatContext)) return <StaticTaskChatCard title={props.title} />;
  if (show === "ask") return <TaskAskCard {...rest} />;
  return <LiveTaskChatCard {...rest} embedWait={show === undefined} />;
}

type AskedCard = Exclude<TaskCard, { kind: "unavailable" }>;

/**
 * A task's question or approval, shown in the Concierge chat on its own. The
 * label under its message names the task. Once answered, decided or turned
 * down, or superseded by a later one, it folds to a small card: what it
 * asked, then how it ended, opening to the original read-only. A card that
 * expired, or whose task ended with it open, folds the same way and takes no
 * answer: its owner carries on in the task's thread.
 */
function TaskAskCard({
  chatId,
  isLatestForChat,
  card,
}: {
  chatId: string;
  title: string;
  isLatestForChat: boolean;
  card?: TaskCard;
}) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const refresh = () => invalidateChatSessions(queryClient);
  if (!card || card.kind === "unavailable") {
    return <p className="text-aux text-muted-foreground">{t("concierge.ask.unavailable")}</p>;
  }
  if (isLatestForChat && cardWaits(card)) {
    return (
      // As wide as a received chat bubble can be (`ChatBubble`'s cap).
      <div className="flex w-full min-w-0 max-w-[min(100%,var(--container-2xl))] flex-col">
        <WaitingTaskCard key={chatId} chatId={chatId} card={card} onRefresh={refresh} />
      </div>
    );
  }
  return <FoldedAskCard card={card} />;
}

/** What a card asked, for its folded line: its first question, or what the approval asks. */
function titleOf(card: AskedCard): string | null {
  if (card.kind === "approval") return card.title;
  const question = (card.render?.props?.questions as { question?: unknown }[] | undefined)?.[0]
    ?.question;
  return typeof question === "string" ? question : null;
}

/** An approval's outcome as the status and resolver its folded copy reads. */
function decided(outcome: TaskApprovalOutcome): {
  status: ApprovalCardStatus;
  resolvedBy: string | null;
} {
  if (outcome.kind === "approved") {
    // An older Rome says only that it was approved, not how its run went.
    const state = outcome.execution?.state;
    const status =
      state === "succeeded"
        ? "executed"
        : state === "failed"
          ? "failed"
          : state === "running"
            ? "executing"
            : "approved";
    return { status, resolvedBy: null };
  }
  if (outcome.kind === "rejected") return { status: "rejected", resolvedBy: null };
  return {
    status: "rejected",
    resolvedBy: outcome.reason === "no_response" ? "rome:task-ended" : "rome:task-stopped",
  };
}

/** The preview an approval card draws, when its approval has one it understands. */
const previewSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("generic"),
      title: z.string(),
      summary: z.string(),
      fields: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
    }),
    z.object({
      kind: z.literal("secret_access"),
      name: z.string(),
      names: z.array(z.string()).optional(),
      ttlMinutes: z.number(),
      reason: z.string(),
      title: z.string(),
      summary: z.string(),
    }),
    z.object({
      kind: z.literal("sensitive_message"),
      channel: z.string(),
      threadId: z.string(),
      text: z.string(),
      reason: z.string().optional(),
    }),
  ])
  .optional()
  .catch(undefined);

/** The plain-text fallback every stored preview carries, such as an old
 *  connection-access request, whose kind Rome no longer draws. */
const storedTextSchema = z.object({ title: z.string(), summary: z.string() });

function previewOf(card: Extract<AskedCard, { kind: "approval" }>) {
  const parsed = previewSchema.parse(card.preview);
  if (parsed) return parsed;
  const stored = storedTextSchema.safeParse(card.preview);
  return {
    kind: "generic" as const,
    title: stored.success ? stored.data.title : card.title,
    summary: stored.success ? stored.data.summary : "",
  };
}

/**
 * A task's question or approval that is no longer open: what it asked, then
 * how it ended (the answer, or that it was dismissed; an approval approved,
 * rejected, or turned down by Rome when the wait ran out or the task was
 * stopped; or still waiting on a newer copy below). It opens to the
 * original, read-only.
 */
function FoldedAskCard({ card }: { card: AskedCard }) {
  const { t } = useTranslation("chat");
  let outcome: string;
  if (!card.outcome) {
    outcome =
      card.kind === "question" && card.expired
        ? t("concierge.ask.expired")
        : card.closed
          ? t("concierge.ask.closed")
          : t("concierge.ask.waitingBelow");
  } else if (card.kind === "approval") {
    const { status, resolvedBy } = decided(card.outcome);
    outcome = approvalOutcome(t, status, resolvedBy);
  } else {
    outcome = answerOutcome(
      t,
      card.outcome.kind === "dismissed" ? { dismissed: true } : card.outcome.answer.output,
    );
  }
  return (
    <SettledCard
      title={titleOf(card)}
      outcome={outcome}
      full={
        card.kind === "approval" ? (
          <ApprovalCard
            approvalId={card.id}
            actionName={card.actionName}
            preview={previewOf(card)}
            status={card.outcome ? decided(card.outcome).status : "pending"}
            resolvedBy={(card.outcome && decided(card.outcome).resolvedBy) || undefined}
            onResolved={() => {}}
            settled="full"
          />
        ) : card.outcome && card.render?.componentId === "question-card" ? (
          <QuestionCard
            widgetId={card.messageId}
            toolUseId={card.id}
            appId="core"
            ui={card.render.ui}
            props={card.render.props}
            result={
              card.outcome.kind === "answered" ? card.outcome.answer.output : { dismissed: true }
            }
            settled="full"
          />
        ) : undefined
      }
    />
  );
}

function StaticTaskChatCard({ title }: { title: string }) {
  const { t } = useTranslation("chat");
  return (
    <div className="w-full min-w-0 max-w-md rounded-16 border border-border bg-surface px-3 py-2">
      <div className="flex min-w-0 items-center gap-3">
        <ChatBubbleIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui text-foreground">{title}</span>
          <span className="text-aux text-muted-foreground">{t("concierge.taskChat")}</span>
        </div>
      </div>
    </div>
  );
}

function LiveTaskChatCard({
  chatId,
  title,
  isLatestForChat,
  embedWait,
  card,
}: {
  chatId: string;
  title: string;
  isLatestForChat: boolean;
  /** A card from before the question showed on its own carries it inside. */
  embedWait: boolean;
  card?: TaskCard;
}) {
  const { t } = useTranslation("chat");
  // The row from the lists already loaded, such as the sidebar's: no list of its own.
  const { session, invalidate, refreshRow } = useChatSession(chatId);
  const [liveRunning, setLiveRunning] = useState<boolean | null>(null);
  useLiveEvents(
    chatStatusTopic,
    {
      session_running: {
        schema: sessionRunningSchema,
        fn: ({ sessionId, running }) => {
          if (sessionId !== chatId) return;
          setLiveRunning(running);
          // A stop changes awaitingGuardian and lastTurnFailed, which the
          // chat's row carries. The sidebar reads the same row on the same
          // event, and the two share one read.
          if (!running) void refreshRow();
        },
      },
    },
    {
      // Events missed while disconnected are gone: read the row again. Cards
      // share one read, as one invalidation reaches every list.
      onReconnect: () => {
        setLiveRunning(null);
        void invalidate();
      },
    },
  );
  const running = liveRunning ?? session?.running ?? false;
  // Only what the task chat itself says live: working, or needing its owner.
  // Every other state is the Tasks panel's to show.
  const label = running
    ? t("concierge.taskStatus.running")
    : session?.awaitingGuardian
      ? t("concierge.taskStatus.waiting")
      : null;
  const refresh = () => invalidate();
  return (
    // One line keeps the compact cap. While a card from before holds its
    // question or approval (`data-chat-task-open`) it is as wide as a message.
    <div className="w-full min-w-0 max-w-md space-y-3 rounded-16 border border-border bg-surface px-3 py-2 has-[[data-chat-task-open]]:max-w-[min(100%,var(--container-2xl))]">
      <div className="flex min-w-0 items-center gap-3">
        <ChatBubbleIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui text-foreground">{session?.name ?? title}</span>
          <span className="text-aux text-muted-foreground">
            {label ? `${t("concierge.taskChat")} · ${label}` : t("concierge.taskChat")}
          </span>
        </div>
        <Button asChild variant="ghost" size="sm" className="shrink-0">
          <Link to={`/chat/${chatId}`}>{t("concierge.openTaskChat")}</Link>
        </Button>
      </div>
      {embedWait && isLatestForChat && !running && cardWaits(card) ? (
        <WaitingTaskCard key={chatId} chatId={chatId} card={card} onRefresh={refresh} />
      ) : null}
    </div>
  );
}

type WidgetUi = ComponentProps<typeof WidgetCard>["ui"];

/** Whether a card's stored `ui` is a card described as data. */
function isWidgetUi(ui: unknown): ui is WidgetUi {
  return (
    !!ui && typeof ui === "object" && Array.isArray((ui as { components?: unknown }).components)
  );
}

/** A task chat's turn takes the task's own fields, so its card sends none. */
const TASK_CHAT_HOST = { turnFields: () => ({}) };

/**
 * The question or approval a task waits on its owner for, drawn from the card
 * Rome filled in, answerable here.
 */
function WaitingTaskCard({
  chatId,
  card,
  onRefresh,
}: {
  chatId: string;
  card: AskedCard;
  onRefresh: () => Promise<void>;
}) {
  const { t } = useTranslation("chat");
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const interaction =
    card.kind === "question"
      ? {
          part: { toolUseId: card.id, render: card.render ?? undefined },
          key: `${card.messageId}:${card.id}`,
          messageId: card.messageId,
        }
      : undefined;
  const approval = card.kind === "approval" ? card : undefined;

  async function refresh() {
    await onRefresh();
  }

  // Core takes the card's events; this hears what it said. A card already
  // answered elsewhere refreshes and says so; a failure lets the guardian retry.
  function settled(outcome: WidgetEventOutcome) {
    if (outcome.ok) setError(null);
    else {
      setError(
        outcome.status === 400
          ? t("concierge.taskCardAlreadyAnswered")
          : t("stream.errors.sendFallback"),
      );
      setAttempt((value) => value + 1);
    }
    void refresh();
  }

  // A connect card says itself why a press failed, such as authorizing not
  // finished yet, and stays for the next press; one answered elsewhere refreshes.
  function connectSettled(outcome: WidgetEventOutcome) {
    if (outcome.ok || outcome.status === 400) void refresh();
  }

  const approvalCard = !!approval;
  const questionCard =
    !approvalCard &&
    !!interaction?.part.render?.builtin &&
    interaction.part.render.componentId === "question-card";
  // A card that connects a service the task needs, or the member's GitHub
  // account its commits name: answered here, the task goes on in its chat.
  const connectUi =
    !approvalCard &&
    interaction?.part.render?.builtin &&
    (interaction.part.render.componentId === "connect-card" ||
      interaction.part.render.componentId === "commit-credit-card") &&
    isWidgetUi(interaction.part.render.ui)
      ? interaction.part.render.ui
      : undefined;
  return (
    <div
      data-chat-task-waiting={chatId}
      data-chat-task-open={approvalCard || questionCard || connectUi ? "" : undefined}
      className="min-w-0 wrap-anywhere"
    >
      {error && (
        <p role="status" className="mb-2 text-aux text-muted-foreground">
          {error}
        </p>
      )}
      {approval ? (
        <ApprovalCard
          key={approval.id}
          approvalId={approval.id}
          actionName={approval.actionName}
          preview={previewOf(approval)}
          status="pending"
          onResolved={() => {
            void refresh();
          }}
        />
      ) : interaction && connectUi ? (
        // The connect events start a turn in the task's chat, as the question's answer does.
        // A renderer that fails to load leaves the task chat to connect in.
        <CardBoundary
          fallback={
            <SettledCard
              title={null}
              outcome={t("concierge.ask.openToAnswer")}
              onOpen={() => navigate(`/chat/${chatId}`)}
              chevron
            />
          }
        >
          <WidgetHostContext.Provider value={TASK_CHAT_HOST}>
            <WidgetCard
              key={`${interaction.key}:${attempt}`}
              widgetId={interaction.messageId}
              toolUseId={interaction.part.toolUseId}
              appId="core"
              ui={connectUi}
              text=""
              waiting={{ onSettled: connectSettled }}
            />
          </WidgetHostContext.Provider>
        </CardBoundary>
      ) : interaction &&
        !(
          interaction.part.render?.builtin &&
          interaction.part.render.componentId === "question-card"
        ) ? (
        // An app's own card, such as a sign-in, is answered in its task chat.
        <SettledCard
          title={null}
          outcome={t("concierge.ask.openToAnswer")}
          onOpen={() => navigate(`/chat/${chatId}`)}
          chevron
        />
      ) : interaction?.part.render?.builtin &&
        interaction.part.render.componentId === "question-card" ? (
        // The answer starts a turn in the task's chat, never with the turn
        // fields of the chat this card is shown in.
        <WidgetHostContext.Provider value={TASK_CHAT_HOST}>
          <QuestionCard
            widgetId={interaction.messageId}
            key={`${interaction.key}:${attempt}`}
            toolUseId={interaction.part.toolUseId}
            appId="core"
            ui={interaction.part.render.ui}
            props={interaction.part.render.props}
            onSettled={settled}
          />
        </WidgetHostContext.Provider>
      ) : null}
    </div>
  );
}
