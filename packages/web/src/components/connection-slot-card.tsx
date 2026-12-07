import { createContext, useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppWindow, Bot, Cpu, Link2, Lock, Mail, Store, User } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { slotCardCopy } from "@/lib/connection-capability-copy";
import type { ConnectionAccountType, ConnectionSlot } from "@/lib/connection-cards";

const accountTypeIcons = {
  personal: User,
  bot: Bot,
  officialApp: AppWindow,
  agentInbox: Mail,
  store: Store,
  agent: Cpu,
} satisfies Record<ConnectionAccountType, typeof User>;

/**
 * The slot-card frame — one card per credential slot in a Connection dialog.
 *
 * Anatomy (from the redesign mockup):
 *   ┌─ header row: [icon] [title / subtitle] [primary action] ─────────────┐
 *   │  ── enablement section (plain text): heading + bulleted list ────────  │
 *   │  ── optional privacy lock box ──────────────────────────────────────  │
 *   │  ── ceremony (children): the service-specific connect controls ──────  │
 *   └──────────────────────────────────────────────────────────────────────┘
 *
 * Connected slots get a solid border and their bullets under "This connection
 * lets your agent". Unconnected slots get a dashed border and bullets under
 * either "This connection will let your agent" (a primary/first slot) or
 * "Adding it lets your agent also" (a secondary add-on slot); state is carried
 * by the heading wording, the list markers are plain. The "Available to add" label
 * above secondary unconnected slots is rendered by the caller (it lives outside
 * the card), driven by {@link availableToAddLabel}.
 *
 * The frame is service-agnostic: it reads all copy through `slotCardCopy` and
 * takes the setup icon, an optional identity title override, the primary action
 * node, and the ceremony as props/children. Per-service agents only supply those
 * pieces — they never restyle the frame.
 *
 * {@link SoleSlotScope} lets the connection heading carry the brand and service
 * during setup. Connected single slots frame only the account summary so their
 * capabilities and setup controls can use the full pane below it.
 */

const SoleSlotContext = createContext(false);

/** Lets a single slot use the pane for setup and frame its connected account summary. */
export function SoleSlotScope({ children }: { children: ReactNode }) {
  return <SoleSlotContext.Provider value={true}>{children}</SoleSlotContext.Provider>;
}

/** Frames an active setup ceremony inside a surface card when the parent
    `ConnectionSlotCard` is bare inside `SoleSlotScope`, and renders children
    bare when the slot card already provides its own outer frame. */
export function SlotCeremonyFrame({ children }: { children: ReactNode }) {
  const soleSlot = useContext(SoleSlotContext);
  if (!soleSlot) return <>{children}</>;
  return <div className="rounded-12 border border-border bg-surface p-4">{children}</div>;
}

/** Whether a slot's credential is held (drives ✓ vs + and the border style). */
export type SlotCardState = "connected" | "unconnected";

export interface ConnectionSlotCardProps {
  /** The service name — the copy namespace (`connections.cards.<service>`). */
  service: string;
  slot: ConnectionSlot;
  state: SlotCardState;
  /**
   * "primary" for the first/only slot, "secondary" for an add-on slot shown
   * once another slot is already present. Only affects the unconnected heading.
   */
  role: "primary" | "secondary";
  /** The header icon for an unconnected slot in a multi-slot card. */
  icon?: ReactNode;
  /**
   * The connected identity to show as the title (e.g. `@botUsername`), used for
   * slots whose card title IS the identity. When null, the card falls back to
   * the slot's copy title.
   */
  identityTitle?: string | null;
  /**
   * The connected-state line under the title (e.g. the phone number or account
   * email). The copy subtitle is setup guidance ("Sign in with your phone
   * number"), so it only renders while unconnected; once connected the card
   * shows this instead when supplied.
   */
  connectedSubtitle?: ReactNode;
  /** The right-aligned primary action (Disconnect / Reconnect), if any. */
  action?: ReactNode;
  /** Leaves the copy title and bullets out, for a card whose own body says it. */
  plain?: boolean;
  /** Leaves the header out, for a connected view whose pane header already
   *  names the account. */
  headerless?: boolean;
  /** The service-specific connect ceremony (controls + inline instructions). */
  children?: ReactNode;
}

export function ConnectionSlotCard({
  service,
  slot,
  state,
  role,
  icon,
  identityTitle,
  connectedSubtitle,
  action,
  plain = false,
  headerless = false,
  children,
}: ConnectionSlotCardProps) {
  const { t } = useTranslation("settings");
  const bare = useContext(SoleSlotContext);
  const connected = state === "connected";
  const copy = slotCardCopy(service, slot, identityTitle != null);

  // The title is the connected identity when the slot supplies one and its copy
  // yields the title to it; otherwise the copy title. A bare card drops the
  // unconnected title — the dialog header already names the service.
  const copyTitle = copy.title ? t(copy.title.key, copy.title.params) : null;
  const title = identityTitle ?? (plain || (bare && !connected) ? null : copyTitle);

  // The setup subtitle ("Sign in with GitHub", "Create the account with @BotFather") is
  // the slot's descriptor in a framed multi-slot card. A bare card drops it too:
  // the ceremony instructions right below say the same thing in more detail.
  const subtitle = connected
    ? connectedSubtitle && (
        <p className="text-ui text-muted-foreground wrap-anywhere">{connectedSubtitle}</p>
      )
    : copy.subtitle &&
      !bare && (
        <p className="text-ui text-muted-foreground">
          {t(copy.subtitle.key, copy.subtitle.params)}
        </p>
      );

  const headingRole = connected ? "connected" : role;
  const accountType = connected ? slot.accountType : undefined;
  const AccountIcon = accountType ? accountTypeIcons[accountType] : Link2;
  const avatarUrl = slot.display?.avatarUrl?.trim() || null;
  const header = !headerless && (connected || title || subtitle || action) && (
    <div className={cn("flex items-start gap-3", connected && "flex-wrap")}>
      <div
        className={cn(
          "flex min-w-0 gap-3",
          connected ? "grow basis-64 items-center" : "flex-1 items-start",
        )}
      >
        {connected ? (
          <Avatar key={avatarUrl ?? "fallback"} className="size-9">
            {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
            <AvatarFallback className="bg-surface-muted text-surface-muted-foreground">
              <AccountIcon className="size-4" aria-hidden />
            </AvatarFallback>
          </Avatar>
        ) : (
          !bare && icon && <div className="mt-1 shrink-0">{icon}</div>
        )}
        <div className="min-w-0 flex-1 space-y-1">
          {connected ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {title && <p className="min-w-0 text-ui text-foreground wrap-anywhere">{title}</p>}
              {accountType && (
                <Badge
                  variant="muted"
                  className="shrink-0 text-surface-muted-foreground whitespace-nowrap"
                >
                  {t(`connections.accountTypes.${accountType}`)}
                </Badge>
              )}
            </div>
          ) : (
            title && <p className="truncate text-ui text-foreground">{title}</p>
          )}
          {subtitle}
        </div>
      </div>
      {action && <div className={connected ? "ml-auto max-w-full" : "shrink-0"}>{action}</div>}
    </div>
  );

  return (
    <section
      className={cn(
        "space-y-4",
        !bare && "rounded-12 border bg-surface p-4",
        !bare && (connected ? "border-border" : "border-dashed border-border"),
      )}
    >
      {bare && connected && header ? <Card className="w-full max-w-md p-4">{header}</Card> : header}

      {!plain && copy.bullets.length > 0 && (
        <div className="space-y-2 text-ui text-foreground">
          <p>{t(`connections.headings.${headingRole}`)}</p>
          <ul className="list-disc space-y-2 pl-5">
            {copy.bullets.map((bullet) => (
              <li key={bullet.key}>{t(bullet.key, bullet.params)}</li>
            ))}
          </ul>
        </div>
      )}

      {copy.privacyNote && (
        <div className="flex items-start gap-2 rounded-8 bg-info-bg p-3 text-ui text-info-fg">
          <Lock className="mt-1 size-4 shrink-0" aria-hidden />
          <span>{t(copy.privacyNote.key, copy.privacyNote.params)}</span>
        </div>
      )}

      {children}
    </section>
  );
}

/** The muted "Available to add" section label rendered above secondary slots. */
export function AvailableToAddLabel() {
  const { t } = useTranslation("settings");
  return (
    <p className="px-1 text-aux text-muted-foreground">
      {t("connections.headings.availableToAdd")}
    </p>
  );
}
