import { agentLabel, canonicalAgent } from "@rome/api-types/account-agents";
import { useTranslation } from "react-i18next";
import { Bot } from "lucide-react";
import { toast } from "sonner";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import { TileConnect } from "@/components/connections/tile-connect";
import type { ConnectionCard } from "@/lib/connection-cards";

/**
 * Account controls under a connected account: its agent, where its kind of
 * connection takes one, and "Add another account" where core says a new
 * account can be added. Both act on the account, not on a slot, so they sit
 * below the slot cards.
 */
export function AccountControls({
  card,
  addStart,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: ConnectionCard;
  /** Where core says to connect another account of the kind, or null when
   *  none can be added. */
  addStart: string | null;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  /** Open another account by its connection id. Rejects when the account is
   *  not listed yet. Without it, the add button is hidden. */
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  const connected = card.slots.some((slot) => slot.state !== null);
  // An account the guardian's own agent answers, such as Rome's Discord bot,
  // has no agent to show: the kind fixes it.
  const showLink =
    card.linkReported &&
    connected &&
    Boolean(card.link) &&
    (card.agent === null || canonicalAgent(card.agent) !== "core:concierge");
  // A second account only makes sense next to a first one that exists.
  const showAdd = connected && addStart !== null && onOpenAccount !== undefined;
  if (!showLink && !showAdd) return null;

  return (
    <div className="space-y-4">
      {showLink && (
        <List className="overflow-hidden rounded-12 border border-border-subtle">
          <AccountAgentRow card={card} />
        </List>
      )}
      {showAdd && (
        <AddAccount
          card={card}
          start={addStart}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      )}
    </div>
  );
}

/** "Add another account": connects a new account of the kind, then opens it. */
export function AddAccount({
  card,
  start,
  first = false,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: Pick<ConnectionCard, "service" | "kindLabel">;
  start: string;
  /** No account is connected yet, so the button says Connect. */
  first?: boolean;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const opened = async (connectionId: string | null) => {
    try {
      if (!connectionId) throw new Error("Core did not name the new account.");
      await onOpenAccount(connectionId);
    } catch {
      void onRefresh();
      // Not an error: the account is connected. The Settings tab's `onFlash`
      // shows errors, so this one goes out as a plain toast.
      toast(t("connections.accounts.addedNotShown"));
    }
  };
  return (
    <TileConnect
      service={card.service}
      name={card.kindLabel}
      start={start}
      label={first ? undefined : t("connections.accounts.add")}
      cancelOnLeave
      onConnected={(connectionId) => void opened(connectionId)}
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

/** The account's agent, read-only. */
function AccountAgentRow({ card }: { card: ConnectionCard }) {
  const { t } = useTranslation("settings");
  const agent = card.agent === null ? null : canonicalAgent(card.agent);
  return (
    <ListRow>
      <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <ListRowContent>
        <ListRowTitle className="truncate">
          {agent ? (
            <span className="font-mono">{agentLabel(agent)}</span>
          ) : (
            t("connections.accounts.noAgentTitle")
          )}
        </ListRowTitle>
        <ListRowDescription>
          {agent
            ? t(
                card.link === "delegate"
                  ? "connections.accounts.agentAnswersForYou"
                  : "connections.accounts.agentSpeaksAs",
              )
            : t("connections.accounts.agentNone")}
        </ListRowDescription>
      </ListRowContent>
    </ListRow>
  );
}
