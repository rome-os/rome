import { ConnectionAppAccess } from "@/components/connections/ConnectionAppAccess";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionHeaderStatus } from "@/components/connections/connection-header-status";
import { DetailPane } from "@/components/connections/detail-pane";
import { AvailableToAddLabel, SoleSlotScope } from "@/components/connection-slot-card";
import { OAuthConnectionSection } from "@/components/connections/oauth-connection-section";
import { ComposioConnectionSection } from "@/components/connections/composio-connection-section";
import { AccountControls } from "@/components/connections/account-controls";
import { isConnectedCard, type ConnectionCard, type ConnectionSlot } from "@/lib/connection-cards";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import { ChatRulesSection } from "@/components/connections/chat-rules-section";
import { Section, SectionHeader, SectionHeading } from "@rome-os/ui/page";
import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";

/**
 * Shared Connection detail body — a list of slot cards. Each slot renders as a
 * {@link ConnectionSlotCard}: a header (icon / connected identity or slot title /
 * subtitle / primary action), a plain-language enablement bullet section (✓ when
 * connected, + when not), an optional privacy note, and the service-specific
 * ceremony inline. Rendered both by the standalone
 * `/settings/connections/:serviceId` page and by the in-list
 * {@link ConnectionDetailPane}, so the two surfaces never drift.
 *
 * The frame is service-agnostic; card-level facts come from `/api/connections`
 * (via the `ConnectionCard` presentation adapter) and each ceremony self-serves
 * its transient state from its own kept ceremony routes. {@link SlotEntry} is
 * the only place that dispatches on the service. Adding or restyling a service
 * touches its own ceremony component and its `connections.cards.<service>`
 * copy, never this file.
 */
export function ConnectionDetailBody({
  card,
  composio,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: ConnectionCard;
  composio: ComposioCliStatus | null;
  /** Re-fetch `/api/connections` (and the Composio status where shown). */
  onRefresh: () => void;
  onFlash: (message: string) => void;
  /** Open another account's card by its connection id, after "Add another
   *  account" connected it. Without it, the add button is hidden. */
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  // A slot is "secondary" (an add-on shown under "Available to add") when it
  // follows the primary slot. Telegram is the only multi-slot connection in
  // v1: its personal-account slot is always secondary to the bot.

  // Each connected account whose kind offers chat rules lists its chats'
  // rules here. A kind that offers none, as an official app, shows none.
  const chatRuleSlots = card.slots.flatMap((slot) =>
    slot.connectionId !== null && slot.state !== null && (slot.chatRules?.length ?? 0) > 0
      ? [{ connectionId: slot.connectionId, identity: slot.identity }]
      : [],
  );

  const body = (
    <div className="space-y-6">
      {card.slots.map((slot, index) => {
        const isSecondary = index > 0;
        const showAvailableToAdd = isSecondary && slot.state === null;
        const role = isSecondary ? "secondary" : "primary";
        return (
          // Keyed by service too: the one GitHub card swaps which connection
          // it shows once one of the two connects.
          <div key={`${card.service}:${slot.key}`} className="space-y-2">
            {showAvailableToAdd && <AvailableToAddLabel />}
            <SlotEntry
              card={card}
              slot={slot}
              role={role}
              composio={composio}
              onRefresh={onRefresh}
              onFlash={onFlash}
              onOpenAccount={onOpenAccount}
            />
          </div>
        );
      })}
      <AccountControls card={card} onRefresh={onRefresh} onOpenAccount={onOpenAccount} />
      {card.slots.map((slot) =>
        slot.connectionId ? (
          <ConnectionAppAccess key={slot.connectionId} connectionId={slot.connectionId} />
        ) : null,
      )}
      {chatRuleSlots.map((slot) => (
        <ConnectionChatRules
          key={slot.connectionId}
          connectionId={slot.connectionId}
          title={chatRuleSlots.length > 1 ? slot.identity : null}
        />
      ))}
    </div>
  );

  // One wrapper whether or not Advanced shows, so the connection above it
  // keeps its state when Advanced goes as it connects: in the desktop shell
  // its section goes on to GitHub's install page once the count arrives.
  return (
    <div className="space-y-6">
      {card.slots.length === 1 ? <SoleSlotScope>{body}</SoleSlotScope> : body}
      {card.advanced ? (
        <AdvancedConnection
          service={card.service}
          cards={card.advanced}
          composio={composio}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      ) : null}
    </div>
  );
}

/**
 * Another way to connect the card's service, folded away by default: the
 * GitHub card's OAuth app, or the Discord card's own bots. It opens by itself
 * while one of its accounts is connected, so nothing connected hides behind
 * it, and while a connect through it is under way, so a guardian back from
 * the platform sees where it stands.
 */
function AdvancedConnection({
  service,
  cards,
  composio,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  /** The service of the card it folds under, which names the toggle. */
  service: string;
  cards: ConnectionCard[];
  composio: ComposioCliStatus | null;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(() =>
    cards.some(
      (card) => isConnectedCard(card) || card.slots.some((slot) => slot.activeSetupCid != null),
    ),
  );
  const panelId = useId();
  const first = cards[0];
  if (!first) return null;
  return (
    <section className="space-y-3">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        {t(`connections.advanced.${service}`)}
        <ChevronDown
          data-icon="inline-end"
          className={open ? "rotate-180 transition-transform" : "transition-transform"}
          aria-hidden
        />
      </Button>
      {open && (
        <div id={panelId} className="space-y-6">
          {first.kind === "oauth" ? (
            <div className="space-y-3">
              <p className="text-ui text-muted-foreground">
                {t(`connections.oauth.advanced.${first.service}`)}
              </p>
              <OAuthConnectionSection
                card={first}
                slot={first.slots[0]!}
                role="primary"
                onRefresh={onRefresh}
                onFlash={onFlash}
              />
            </div>
          ) : (
            // Each own account as its own page shows it, its agent, apps and
            // chat rules; "Add another account" only under the last.
            cards.map((card, index) => (
              <ConnectionDetailBody
                key={card.route}
                card={card}
                composio={composio}
                onRefresh={onRefresh}
                onFlash={onFlash}
                onOpenAccount={index === cards.length - 1 ? onOpenAccount : undefined}
              />
            ))
          )}
        </div>
      )}
    </section>
  );
}

/** One account's chat rules, under a heading of its own. */
function ConnectionChatRules({
  connectionId,
  title,
}: {
  connectionId: string;
  /** The account's name, where the card holds more than one. */
  title: string | null;
}) {
  const { t } = useTranslation("settings");
  const headingId = useId();
  return (
    <Section aria-labelledby={headingId}>
      <SectionHeader>
        <SectionHeading>
          {/* Under the connection's own heading, so one level below it. */}
          <h3
            id={headingId}
            data-slot="section-title"
            className="text-section [text-wrap-style:balance] text-foreground"
          >
            {title
              ? `${t("channels.conversationSettings.chatRules.title")} · ${title}`
              : t("channels.conversationSettings.chatRules.title")}
          </h3>
        </SectionHeading>
      </SectionHeader>
      <ChatRulesSection connectionId={connectionId} />
    </Section>
  );
}

/**
 * Render one slot. Every service self-composes its own {@link ConnectionSlotCard}
 * (owning the header icon, connected identity, and Disconnect/Reconnect action)
 * and mounts its ceremony as the card's children — so the connected identity +
 * primary action sit in the header row per the mockup. This is the only place
 * that dispatches on the service; adding or restyling a service touches its own
 * ceremony component and its `connections.cards.<service>` copy.
 */
function SlotEntry({
  card,
  slot,
  role,
  composio,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: ConnectionCard;
  slot: ConnectionSlot;
  role: "primary" | "secondary";
  composio: ComposioCliStatus | null;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  // Talk channels all render through the single generic ChannelConnectCard,
  // driven by a per-service config. Telegram carries two slots — the bot
  // (primary) and the guardian's own account (the `session` slot, keyed to
  // that brand's personal-account config).
  const channelConfig =
    slot.key === "session" && CHANNEL_CONFIGS[`${card.service}_user`]
      ? CHANNEL_CONFIGS[`${card.service}_user`]
      : CHANNEL_CONFIGS[card.service];
  if (channelConfig) {
    // Open the account once it connects: an account that starts fresh can get
    // a channel, and so a route, other than the card it connected from.
    const opened = onOpenAccount
      ? (connectionId: string | null) => {
          if (!connectionId) return onRefresh();
          void Promise.resolve(onOpenAccount(connectionId)).catch(() => onRefresh());
        }
      : undefined;
    return (
      <ChannelConnectCard
        config={channelConfig}
        slot={slot}
        role={role}
        onRefresh={onRefresh}
        onConnected={opened}
      />
    );
  }

  if (card.kind === "oauth") {
    return (
      <OAuthConnectionSection
        card={card}
        slot={slot}
        role={role}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    );
  }

  // The only remaining kind is composio (channel services + oauth are all
  // handled above).
  return (
    <ComposioConnectionSection
      card={card}
      slot={slot}
      role={role}
      composio={composio}
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

/** A card's detail as a pane in place of the Settings › Connections grids. */
export function ConnectionDetailPane({
  card,
  backLabel,
  composio,
  onClose,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: ConnectionCard;
  backLabel: string;
  composio: ComposioCliStatus | null;
  onClose: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  return (
    <DetailPane
      label={card.label}
      backLabel={backLabel}
      onClose={onClose}
      mark={<ConnectionBrandBadge connection={card.service} />}
      status={<ConnectionHeaderStatus card={card} />}
    >
      <ConnectionDetailBody
        key={card.route}
        card={card}
        composio={composio}
        onRefresh={onRefresh}
        onFlash={onFlash}
        onOpenAccount={onOpenAccount}
      />
    </DetailPane>
  );
}
