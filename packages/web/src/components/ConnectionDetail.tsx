import { ConnectionAppAccess } from "@/components/connections/ConnectionAppAccess";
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
  addStart = null,
  composio,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  card: ConnectionCard;
  /** Where core says to connect another account of the kind, or null. */
  addStart?: string | null;
  composio: ComposioCliStatus | null;
  /** Re-fetch `/api/connections` (and the Composio status where shown). */
  onRefresh: () => void;
  onFlash: (message: string) => void;
  /** Open another account's card by its connection id, after "Add another
   *  account" connected it. Without it, the add button is hidden. */
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  // A slot is "secondary" (an add-on shown under "Available to add") when it
  // follows the primary slot.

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
      <AccountControls
        card={card}
        addStart={addStart}
        onRefresh={onRefresh}
        onFlash={onFlash}
        onOpenAccount={onOpenAccount}
      />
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
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
      ) : null}
    </div>
  );
}

/**
 * Another way to connect the card's account, folded away by default: the
 * GitHub card's OAuth app. It opens by itself while a connect through it is
 * under way, so a guardian back from the platform sees where it stands.
 */
function AdvancedConnection({
  service,
  cards,
  onRefresh,
  onFlash,
}: {
  /** The service of the card it folds under, which names the toggle. */
  service: string;
  cards: ConnectionCard[];
  onRefresh: () => void;
  onFlash: (message: string) => void;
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
        <div id={panelId} className="space-y-3">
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
  // driven by a per-service config.
  const channelConfig = CHANNEL_CONFIGS[card.service];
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
