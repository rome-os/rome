import {
  type DashboardAccessView,
  type TeamInvite,
  type TeamInviteResult,
} from "@rome/api-types/dashboard-access";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Link2, Mail, MoreHorizontal, RefreshCw, TriangleAlert, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { RomeConfirmDialog, useConfirm } from "@/components/rome-confirm-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { DiscordPanel, useTeamDiscord } from "@/components/team-discord";
import { GitHubPanel, useGitHubLinkOutcome, useTeamGitHub } from "@/components/team-github";
import { InlineSkeleton, TextSkeleton } from "@/components/inline-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { PlatformPanels, PlatformPanelsSkeleton } from "@/components/team-platforms";
import { SlackPanels, useTeamSlack } from "@/components/team-slack";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { cn } from "@/lib/utils";
import { FetchJsonError, fetchJson } from "@/lib/fetch-json";
import { awaitsFirstRead } from "@/lib/first-read";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";

// The team: the people who use this Rome as the guardian does, and the invite
// links that wait to be used. Contract: docs/design/access.md.

const TEAM_QUERY_KEY = ["dashboard-access"] as const;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A link's full address: the one core knows, else this page's origin. */
function fullUrl(path: string, url?: string | null): string {
  return url ?? new URL(path, window.location.origin).toString();
}

function useTeam() {
  return useQuery({
    queryKey: TEAM_QUERY_KEY,
    queryFn: () =>
      fetchJson<DashboardAccessView>("/api/dashboard-access", {
        fallback: "Failed to load the team.",
      }),
  });
}

/** "in 6 days", "in 3 hours", in the page's language. */
function useExpiresIn(): (iso: string) => string {
  const { i18n } = useTranslation();
  return (iso) => {
    const rtf = new Intl.RelativeTimeFormat(i18n.language, { numeric: "auto" });
    const left = new Date(iso).getTime() - Date.now();
    const days = Math.floor(left / 86_400_000);
    if (days >= 1) return rtf.format(days, "day");
    return rtf.format(Math.max(1, Math.ceil(left / 3_600_000)), "hour");
  };
}

/**
 * A link to hand over by hand after its email could not go: to `to`, or from
 * a Rome that sends no email when `to` is null.
 */
interface HandOver {
  url: string;
  to: string | null;
}

export function TeamSection() {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const team = useTeam();
  const discord = useTeamDiscord();
  const slack = useTeamSlack();
  const github = useTeamGitHub();
  useGitHubLinkOutcome();
  const identity = useDashboardIdentity();
  const expiresIn = useExpiresIn();
  const { copy } = useCopyFeedback();
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // Held here, so an address typed before the team failed to load is there after Retry.
  const [inviteEmail, setInviteEmail] = useState("");
  const { confirm, dialog } = useConfirm();
  const refresh = () => queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEY });

  // Every action ends by reading the team again, so the page shows what core holds.
  async function act(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("team.members.saveFailedFallback"));
    } finally {
      setBusy(false);
      void refresh();
    }
  }

  // Removes one person on the server, so someone who joined through a link
  // after this page loaded is never dropped with them.
  function removeMember(email: string) {
    setRemoving(null);
    void act(async () => {
      await fetchJson(`/api/team/members/${encodeURIComponent(email)}`, {
        method: "DELETE",
        fallback: t("team.members.saveFailedFallback"),
      });
    });
  }

  function revoke(invite: TeamInvite) {
    void act(async () => {
      await fetchJson(`/api/team/invites/${encodeURIComponent(invite.id)}`, {
        method: "DELETE",
        fallback: t("team.invite.failed"),
      });
      toast.success(t("team.invite.revoked"));
    });
  }

  function resend(invite: TeamInvite) {
    void act(async () => {
      try {
        const result = await fetchJson<TeamInviteResult>(
          `/api/team/invites/${encodeURIComponent(invite.id)}/resend`,
          { method: "POST", fallback: t("team.invite.failed") },
        );
        const to = invite.undeliveredTo ?? invite.sentTo;
        if (result.email === "sent") {
          toast.success(t("team.invite.sentTo", { email: to }));
        } else {
          toast.error(t("team.invite.notDelivered", { email: to }));
        }
      } catch (error) {
        if (error instanceof FetchJsonError && error.code === "resend_cooldown") {
          toast.error(t("team.invite.cooldown"));
          return;
        }
        throw error;
      }
    });
  }

  async function copyLink(invite: TeamInvite) {
    if (await copy(fullUrl(invite.path, invite.url))) toast.success(t("team.invite.copied"));
  }

  // Whose row is the reader's own decides its panels too. One failed read of
  // any is enough to go on without it.
  const platformsPending =
    awaitsFirstRead(identity) ||
    awaitsFirstRead(discord) ||
    awaitsFirstRead(slack) ||
    awaitsFirstRead(github);
  const slackWorkspaces = slack.data?.workspaces?.length ?? 0;
  const people = team.data && team.data.cloudEmailAccess.length + (team.data.guardian ? 1 : 0);
  const skeletonPeople = useRememberedCount("team.people", people, 1);
  const skeletonInvites = useRememberedCount("team.invites", team.data?.invites.length, 0);
  // The account panels each person's row holds.
  const skeletonPanels = useRememberedCount(
    "team.panels",
    discord.data && slack.data && Number(discord.data.on === true) + slackWorkspaces,
    0,
  );
  // A member's own row holds one more, for GitHub, with a choice under it until one is linked.
  const skeletonGitHub = useRememberedCount(
    "team.github",
    github.data && (github.data.member ? (github.data.account ? 1 : 2) : 0),
    0,
  );
  const skeletonOwnPanels = skeletonPanels + Number(skeletonGitHub > 0);
  // Which row is the reader's own: the guardian's comes first, then the members in order.
  const ownEmail = identity.data?.kind === "visitor" ? identity.data.email.toLowerCase() : null;
  const skeletonOwnRow = useRememberedCount(
    "team.own-row",
    identity.data && team.data
      ? ownEmail === null
        ? 0
        : Math.max(
            0,
            team.data.cloudEmailAccess.findIndex((email) => email.toLowerCase() === ownEmail) +
              (team.data.guardian ? 1 : 0),
          )
      : undefined,
    0,
  );

  // Members who never signed in have a line more, and the guardian with a name too.
  const skeletonUnsigned = useRememberedCount(
    "team.unsigned",
    team.data &&
      team.data.cloudEmailAccess.filter((email) => !team.data.joined.includes(email)).length,
    0,
  );
  const guardianDetail = useRememberedCount(
    "team.guardian-detail",
    team.data && Number(Boolean(team.data.guardian?.name && team.data.guardian.email)),
    1,
  );

  if (team.isError) {
    return (
      <Card>
        <CardContent className="flex flex-col items-start gap-3">
          <p className="text-ui text-destructive">{t("team.members.loadFailed")}</p>
          <Button type="button" size="sm" onClick={() => void team.refetch()}>
            <RefreshCw data-icon="inline-start" />
            {t("page.retry")}
          </Button>
        </CardContent>
      </Card>
    );
  }

  const pending = team.isPending;
  // The words a member's line ends in, so it wraps as it will.
  const memberPlaceholder = (unsigned: boolean) => ({
    detail: unsigned && <TextSkeleton>{t("team.members.notSignedInHint")}</TextSkeleton>,
    end: (
      <>
        <span data-slot="skeleton" className="animate-pulse rounded-full bg-muted">
          <span className="invisible">
            <StatusPill
              tone="success"
              label={unsigned ? t("team.members.notSignedIn") : t("team.members.active")}
            />
          </span>
        </span>
        <Skeleton className="size-[var(--control-h-sm)]" />
      </>
    ),
  });
  // Which row is the reader's own is known only with their identity. The rows wait
  // for it when that row holds panels, so its extra height never leaves and returns.
  const rowsPending = pending || (skeletonOwnPanels > 0 && awaitsFirstRead(identity));
  const {
    cloudEmailAccess: emails = [],
    joined = [],
    invites = [],
    guardian = null,
    avatars = {},
  } = team.data ?? {};
  const joinedSet = new Set(joined);
  const discordNames = discord.data?.members ?? {};
  // A person's account panels show while Rome's Discord bot is on or a Slack
  // workspace is connected to this Rome.
  const platformsOn = discord.data?.on === true || slackWorkspaces > 0;
  const me = identity.data;
  const myEmail = me?.kind === "visitor" ? me.email.toLowerCase() : null;
  const guardianName = guardian?.name ?? guardian?.email ?? t("team.discord.guardian");
  const guardianRow = guardian && (
    <TeamRow
      mark={<PersonAvatar name={guardianName} src={guardian.avatarUrl} />}
      name={guardianName}
      detail={guardian.name ? (guardian.email ?? undefined) : undefined}
      below={
        platformsPending ? (
          <PlatformPanelsSkeleton mine={!me || me.kind === "guardian"} count={skeletonPanels} />
        ) : (
          platformsOn && (
            <PlatformPanels mine={me?.kind === "guardian"}>
              <DiscordPanel
                discord={discord.data}
                mine={me?.kind === "guardian"}
                account={discord.data?.guardian ?? undefined}
              />
              <SlackPanels
                slack={slack.data}
                mine={me?.kind === "guardian"}
                accountIn={(workspace) => workspace.guardian ?? undefined}
              />
            </PlatformPanels>
          )
        )
      }
      end={
        <Badge variant="muted" className="shrink-0">
          {t("team.discord.guardian")}
        </Badge>
      }
    />
  );

  return (
    <div className="flex w-full max-w-2xl flex-col gap-4">
      <TeamCard title={t("team.members.title")} count={pending ? null : emails.length}>
        <InviteRow
          email={inviteEmail}
          setEmail={setInviteEmail}
          ready={!pending}
          onCreated={() => void refresh()}
        />
        {!rowsPending && guardianRow && emails.length === 0 && (
          <ul className="divide-y divide-border">{guardianRow}</ul>
        )}
        {rowsPending ? (
          <>
            <ul role="status" aria-label={t("page.loading")} className="divide-y divide-border">
              {Array.from({ length: skeletonPeople }, (_, index) => (
                <TeamRowSkeleton
                  key={index}
                  mine={index === skeletonOwnRow}
                  panels={index === skeletonOwnRow ? skeletonOwnPanels : skeletonPanels}
                  githubChoice={index === skeletonOwnRow && skeletonGitHub > 1}
                  {...(index === 0
                    ? {
                        detail: guardianDetail > 0 && <InlineSkeleton className="h-3 w-32" />,
                        end: (
                          <Badge variant="muted">
                            <TextSkeleton>{t("team.discord.guardian")}</TextSkeleton>
                          </Badge>
                        ),
                      }
                    : memberPlaceholder(index >= skeletonPeople - skeletonUnsigned))}
                />
              ))}
            </ul>
            {/* A guardian alone reads a line that says so. */}
            {skeletonPeople <= 1 && (
              <p aria-hidden className="px-4 py-3 text-ui">
                <InlineSkeleton className="h-3.5 w-56 max-w-full" />
              </p>
            )}
          </>
        ) : emails.length === 0 ? (
          <p className="px-4 py-3 text-ui text-muted-foreground">{t("team.members.empty")}</p>
        ) : (
          <ul aria-label={t("team.members.title")} className="divide-y divide-border">
            {guardianRow}
            {emails.map((email) => {
              const signedIn = joinedSet.has(email);
              const mine = email.toLowerCase() === myEmail;
              // A member's own line also shows whose name their commits carry.
              const githubHere = mine && github.data?.member === true;
              return (
                <TeamRow
                  key={email}
                  mark={<PersonAvatar name={email} src={avatars[email]} />}
                  name={email}
                  detail={signedIn ? undefined : t("team.members.notSignedInHint")}
                  below={
                    platformsPending ? (
                      <PlatformPanelsSkeleton
                        mine={mine}
                        count={mine ? skeletonOwnPanels : skeletonPanels}
                        githubChoice={mine && skeletonGitHub > 1}
                      />
                    ) : (
                      (platformsOn || githubHere) && (
                        <PlatformPanels mine={mine}>
                          {githubHere && <GitHubPanel github={github.data} />}
                          <DiscordPanel
                            discord={discord.data}
                            mine={mine}
                            account={discordNames[email]}
                          />
                          <SlackPanels
                            slack={slack.data}
                            mine={mine}
                            accountIn={(workspace) => workspace.members[email]}
                          />
                        </PlatformPanels>
                      )
                    )
                  }
                  end={
                    <>
                      <StatusPill
                        tone={signedIn ? "success" : "warning"}
                        label={signedIn ? t("team.members.active") : t("team.members.notSignedIn")}
                      />
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <IconButton
                            size="sm"
                            label={t("team.members.actions", { name: email })}
                            icon={<MoreHorizontal />}
                            className="text-muted-foreground hover:text-foreground"
                            disabled={busy}
                          />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => setRemoving(email)}
                          >
                            {t("team.members.removeAction")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </>
                  }
                />
              );
            })}
          </ul>
        )}
      </TeamCard>

      {pending && skeletonInvites > 0 && (
        <TeamCard title={t("team.invite.pendingTitle")} count={null}>
          <ul aria-hidden className="divide-y divide-border">
            {Array.from({ length: skeletonInvites }, (_, index) => (
              <TeamRowSkeleton
                key={index}
                mine={false}
                panels={0}
                detail={
                  <TextSkeleton>
                    {t("team.invite.sentMeta", {
                      when: expiresIn(new Date(Date.now() + 6.5 * 86_400_000).toISOString()),
                    })}
                  </TextSkeleton>
                }
                end={
                  <>
                    <Button type="button" variant="outline" size="sm" disabled>
                      <Link2 data-icon="inline-start" aria-hidden />
                      {t("team.invite.copyAction")}
                    </Button>
                    <Button type="button" variant="outline" size="sm" disabled>
                      {t("team.invite.resendAction")}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" disabled>
                      {t("team.invite.revokeAction")}
                    </Button>
                  </>
                }
              />
            ))}
          </ul>
        </TeamCard>
      )}
      {invites.length > 0 && (
        <TeamCard title={t("team.invite.pendingTitle")} count={invites.length}>
          <ul aria-label={t("team.invite.pendingTitle")} className="divide-y divide-border">
            {invites.map((invite) => {
              const when = expiresIn(invite.expiresAt);
              // An email that did not get through: the link waits to be
              // shared by hand, or emailed again.
              const undelivered = invite.undeliveredTo ?? null;
              const address = undelivered ?? invite.sentTo;
              const name = invite.invitedEmail ?? address ?? t("team.invite.rowLink");
              return (
                <TeamRow
                  key={invite.id}
                  mark={
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-full",
                        undelivered
                          ? "bg-warning-bg text-warning-fg"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {address ? (
                        <Mail className="size-4" aria-hidden />
                      ) : (
                        <Link2 className="size-4" aria-hidden />
                      )}
                    </span>
                  }
                  name={name}
                  detail={
                    undelivered
                      ? t("team.invite.undeliveredMeta")
                      : invite.sentTo
                        ? t("team.invite.sentMeta", { when })
                        : t("team.invite.linkMeta", { when })
                  }
                  detailTone={undelivered ? "warning" : undefined}
                  end={
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void copyLink(invite)}
                      >
                        <Link2 data-icon="inline-start" aria-hidden />
                        {t("team.invite.copyAction")}
                      </Button>
                      {address && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => resend(invite)}
                        >
                          {undelivered
                            ? t("team.invite.retryAction")
                            : t("team.invite.resendAction")}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        className="text-destructive-fg hover:text-destructive-fg"
                        aria-label={t("team.invite.revokeLabel", { name })}
                        onClick={() =>
                          confirm(
                            {
                              title: t("team.invite.revokeTitle", { name }),
                              description: t("team.invite.revokeBody"),
                              confirmLabel: t("team.invite.revokeAction"),
                            },
                            () => revoke(invite),
                          )
                        }
                      >
                        {t("team.invite.revokeAction")}
                      </Button>
                    </div>
                  }
                />
              );
            })}
          </ul>
        </TeamCard>
      )}

      <RomeConfirmDialog
        open={removing !== null}
        title={t("team.members.removeTitle", { email: removing ?? "" })}
        description={t("team.members.removeBody")}
        confirmLabel={t("team.members.removeAction")}
        destructive
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && removeMember(removing)}
      />
      {dialog}
    </div>
  );
}

/** A person's Rome Cloud picture, or the first letter of their name without one. */
function PersonAvatar({ name, src }: { name: string; src?: string | null }) {
  return (
    <Avatar>
      {src ? <AvatarImage src={src} alt="" /> : null}
      <AvatarFallback className="bg-primary/15 text-primary-text">
        {name[0]?.toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

/** A bordered card with a titled header and a count, holding rows. */
function TeamCard({
  title,
  count,
  children,
}: {
  title: string;
  /** Null while it loads. */
  count: number | null;
  children: ReactNode;
}) {
  return (
    <section className="divide-y divide-border overflow-hidden rounded-12 border border-border bg-surface">
      <header className="flex items-center gap-2 px-4 py-3">
        <h3 className="text-section text-foreground">{title}</h3>
        {count === null ? (
          <Skeleton className="size-5 rounded-full" />
        ) : (
          <Badge variant="muted" className="h-5 min-w-5 justify-center">
            {count}
          </Badge>
        )}
      </header>
      {children}
    </section>
  );
}

function StatusPill({ tone, label }: { tone: "success" | "warning"; label: string }) {
  return (
    <Badge variant={tone} className="shrink-0 gap-2 whitespace-nowrap">
      <span
        aria-hidden
        className={cn("size-1.5 rounded-full", tone === "success" ? "bg-success" : "bg-warning")}
      />
      {label}
    </Badge>
  );
}

function TeamRow({
  mark,
  name,
  detail,
  detailTone,
  below,
  end,
}: {
  mark: ReactNode;
  name: ReactNode;
  detail?: ReactNode;
  /** Paints the detail when it asks the team to act. */
  detailTone?: "warning";
  /** A block on its own line under the row, as wide as it, such as the
   *  person's Discord account. */
  below?: ReactNode;
  end: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      {/* On a phone the row has no room for the address beside its actions, so
          the actions wrap under it, to the right. */}
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2">
        {mark}
        <span className="flex min-w-40 flex-1 flex-col">
          <span className="truncate text-ui text-foreground">{name}</span>
          {detail && (
            <span
              className={cn(
                "text-aux sm:truncate",
                detailTone === "warning" ? "text-warning-fg" : "text-muted-foreground",
              )}
            >
              {detail}
            </span>
          )}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-2">{end}</div>
      </div>
      {below}
    </li>
  );
}

/** A person's row while the team loads, over the `panels` it is expected to hold. */
function TeamRowSkeleton({
  mine,
  panels,
  githubChoice,
  detail,
  end = <Skeleton className="h-[var(--control-h-sm)] w-16" />,
}: {
  mine: boolean;
  panels: number;
  githubChoice?: boolean;
  detail?: ReactNode;
  end?: ReactNode;
}) {
  return (
    <TeamRow
      mark={<Skeleton className="size-8 shrink-0 rounded-full" />}
      name={<InlineSkeleton className="h-3.5 w-40 max-w-full" />}
      detail={detail}
      below={<PlatformPanelsSkeleton mine={mine} count={panels} githubChoice={githubChoice} />}
      end={end}
    />
  );
}

/**
 * The email field that sends an invite link. When the email cannot go, the
 * row hands over the link to send another way.
 */
function InviteRow({
  email,
  setEmail,
  ready,
  onCreated,
}: {
  email: string;
  setEmail: (email: string) => void;
  /** False until the team is first read: a read already on its way when an invite
   *  is made would answer without it. */
  ready: boolean;
  onCreated: () => void;
}) {
  const { t } = useTranslation("settings");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [handOver, setHandOver] = useState<HandOver | null>(null);
  const { copiedText, copy } = useCopyFeedback();

  async function send() {
    // Enter in the field could send again while the first request runs.
    if (sending || !ready) return;
    const to = email.trim();
    if (!EMAIL_RE.test(to)) {
      setError(t("team.invite.invalidEmail"));
      return;
    }
    setSending(true);
    setError("");
    setHandOver(null);
    try {
      const result = await fetchJson<TeamInviteResult>("/api/team/invites", {
        method: "POST",
        json: { email: to },
        fallback: t("team.invite.failed"),
      });
      onCreated();
      setEmail("");
      if (result.email === "sent") {
        toast.success(t("team.invite.sentTo", { email: to }));
      } else {
        const url = fullUrl(result.invite.path, result.url);
        setHandOver({ url, to: result.email === "failed" ? to : null });
        await copy(url);
      }
    } catch (err) {
      setError(
        err instanceof FetchJsonError && err.code === "too_many_invites"
          ? t("team.invite.tooMany")
          : err instanceof Error
            ? err.message
            : t("team.invite.failed"),
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-center gap-2">
        <Input
          readOnly={sending}
          type="email"
          aria-label={t("team.invite.emailLabel")}
          size="md"
          value={email}
          placeholder={t("team.invite.placeholder")}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            setEmail(event.target.value);
            if (error) setError("");
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || isImeCompositionEvent(event)) return;
            event.preventDefault();
            void send();
          }}
        />
        <Button
          type="button"
          size="md"
          disabled={!ready || sending || !email.trim()}
          onClick={() => void send()}
        >
          {sending ? t("team.invite.sending") : t("team.invite.send")}
        </Button>
      </div>
      {error && <p className="text-aux text-destructive-fg">{error}</p>}
      {handOver && (
        <div
          role="status"
          className="relative space-y-3 rounded-12 border border-warning/30 bg-warning-bg px-4 py-3"
        >
          <div className="flex items-start gap-3 pr-8">
            <TriangleAlert className="mt-1 size-4 shrink-0 text-warning-fg" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-section text-foreground">
                {handOver.to
                  ? t("team.invite.notDelivered", { email: handOver.to })
                  : t("team.invite.noEmail")}
              </p>
              <p className="text-aux text-muted-foreground">{t("team.invite.handOverBody")}</p>
            </div>
          </div>
          <IconButton
            size="sm"
            label={t("team.invite.done")}
            icon={<X />}
            className="absolute top-2 right-2 text-muted-foreground hover:text-foreground"
            onClick={() => setHandOver(null)}
          />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:pl-7">
            <Input
              readOnly
              size="md"
              className="font-mono"
              value={handOver.url}
              aria-label={t("team.invite.linkLabel")}
              onFocus={(event) => event.currentTarget.select()}
            />
            {copiedText === handOver.url ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                className="border-success/30 bg-success-bg text-success-fg hover:bg-success-bg hover:text-success-fg"
                onClick={() => void copy(handOver.url)}
              >
                <Check data-icon="inline-start" aria-hidden />
                {t("team.invite.copiedShort")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => void copy(handOver.url)}
              >
                {t("team.invite.copy")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
