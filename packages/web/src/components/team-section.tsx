import {
  type DashboardAccessView,
  type TeamInvite,
  type TeamInviteResult,
} from "@rome/api-types/dashboard-access";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, MoreHorizontal, Plus, RefreshCw } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { FetchJsonError, fetchJson } from "@/lib/fetch-json";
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

export function TeamSection() {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const team = useTeam();
  const expiresIn = useExpiresIn();
  const { copy } = useCopyFeedback();
  const [inviting, setInviting] = useState(false);
  const [busy, setBusy] = useState(false);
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
        if (result.email === "sent") {
          toast.success(t("team.invite.sentTo", { email: invite.sentTo }));
        } else {
          toast.error(t("team.invite.emailFailed"));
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

  if (team.isPending) return null;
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

  const { cloudEmailAccess: emails, joined, invites } = team.data;
  const joinedSet = new Set(joined);

  return (
    <>
      <FormRows>
        <FormRow>
          <FormRowHeading>
            <FormRowLabel>{t("team.members.title")}</FormRowLabel>
            <FormRowDescription>{t("team.members.description")}</FormRowDescription>
          </FormRowHeading>
          <FormRowControl>
            <Button type="button" size="sm" onClick={() => setInviting(true)}>
              <Plus data-icon="inline-start" aria-hidden />
              {t("team.invite.open")}
            </Button>
          </FormRowControl>
        </FormRow>
        {emails.length === 0 && invites.length === 0 ? (
          <p className="px-4 py-3 text-ui text-muted-foreground">{t("team.members.empty")}</p>
        ) : (
          <ul aria-label={t("team.members.title")} className="divide-y divide-border">
            {emails.map((email) => (
              <TeamRow
                key={email}
                mark={
                  <Avatar size="sm">
                    <AvatarFallback className="bg-primary/15 text-primary">
                      {email[0]?.toUpperCase()}
                    </AvatarFallback>
                  </Avatar>
                }
                name={email}
                status={
                  joinedSet.has(email) ? t("team.members.joined") : t("team.members.notSignedIn")
                }
                menuLabel={t("team.members.actions", { name: email })}
                disabled={busy}
                actions={[
                  {
                    label: t("team.members.removeAction"),
                    destructive: true,
                    onSelect: () => removeMember(email),
                  },
                ]}
              />
            ))}
            {invites.map((invite) => (
              <TeamRow
                key={invite.id}
                mark={
                  <span className="flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Link2 className="size-4" aria-hidden />
                  </span>
                }
                name={
                  invite.sentTo
                    ? t("team.invite.rowSentTo", { email: invite.sentTo })
                    : t("team.invite.rowLink")
                }
                status={t("team.invite.expires", { when: expiresIn(invite.expiresAt) })}
                menuLabel={t("team.invite.actions")}
                disabled={busy}
                actions={[
                  { label: t("team.invite.copyAction"), onSelect: () => void copyLink(invite) },
                  ...(invite.sentTo
                    ? [{ label: t("team.invite.resendAction"), onSelect: () => resend(invite) }]
                    : []),
                  {
                    label: t("team.invite.revokeAction"),
                    destructive: true,
                    onSelect: () => revoke(invite),
                  },
                ]}
              />
            ))}
          </ul>
        )}
      </FormRows>
      <InviteDialog
        open={inviting}
        onClose={() => setInviting(false)}
        onCreated={() => void refresh()}
      />
    </>
  );
}

interface RowAction {
  label: string;
  destructive?: boolean;
  onSelect: () => void;
}

function TeamRow({
  mark,
  name,
  status,
  menuLabel,
  actions,
  disabled,
}: {
  mark: ReactNode;
  name: string;
  status: string;
  menuLabel: string;
  actions: RowAction[];
  disabled: boolean;
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      {mark}
      <span className="min-w-0 flex-1 truncate text-ui text-foreground">{name}</span>
      <span className="shrink-0 text-aux text-muted-foreground">{status}</span>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            label={menuLabel}
            icon={<MoreHorizontal />}
            className="text-muted-foreground hover:text-foreground"
            disabled={disabled}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actions.map((action) => (
            <DropdownMenuItem
              key={action.label}
              variant={action.destructive ? "destructive" : "default"}
              onSelect={action.onSelect}
            >
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/** What the dialog shows: the form, or a link to hand over with why. */
type DialogStep = { kind: "compose" } | { kind: "link"; url: string; note: string };

function InviteDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useTranslation("settings");
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [step, setStep] = useState<DialogStep>({ kind: "compose" });
  const { copiedText, copy } = useCopyFeedback();
  const emailRef = useRef<HTMLInputElement>(null);

  function close() {
    onClose();
    setEmail("");
    setError("");
    setStep({ kind: "compose" });
  }

  // Shows the link with `note`, copied when the browser lets it be.
  async function handOver(url: string, note: string) {
    setStep({ kind: "link", url, note });
    await copy(url);
  }

  // Makes the link and emails it. When the email cannot go, the dialog hands
  // the link over to send another way.
  async function send() {
    // Enter in the field could send again while the first request runs.
    if (sending) return;
    const to = email.trim();
    if (!EMAIL_RE.test(to)) {
      setError(t("team.invite.invalidEmail"));
      return;
    }
    setSending(true);
    setError("");
    try {
      const result = await fetchJson<TeamInviteResult>("/api/team/invites", {
        method: "POST",
        json: { email: to },
        fallback: t("team.invite.failed"),
      });
      onCreated();
      const url = fullUrl(result.invite.path, result.url);
      if (result.email === "sent") {
        toast.success(t("team.invite.sentTo", { email: to }));
        close();
      } else {
        await handOver(
          url,
          result.email === "unavailable"
            ? t("team.invite.emailUnavailable")
            : t("team.invite.emailFailed"),
        );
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
    <Dialog
      open={open}
      onClose={close}
      size="sm"
      initialFocusRef={emailRef}
      aria-describedby={undefined}
    >
      <DialogHeader onClose={close} closeLabel={t("common.close")}>
        <DialogTitle>{t("team.invite.title")}</DialogTitle>
      </DialogHeader>
      {step.kind === "compose" ? (
        <>
          <DialogBody>
            <Input
              ref={emailRef}
              readOnly={sending}
              type="email"
              aria-label={t("team.invite.emailLabel")}
              size="md"
              value={email}
              placeholder={t("team.members.placeholder")}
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
            {error && <p className="mt-2 text-aux text-destructive-fg">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              size="md"
              disabled={sending || !email.trim()}
              onClick={() => void send()}
            >
              {sending ? t("team.invite.sending") : t("team.invite.send")}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <>
          <DialogBody className="space-y-3">
            <p className="text-ui text-foreground">{step.note}</p>
            <div className="flex gap-2">
              <Input
                readOnly
                size="md"
                value={step.url}
                aria-label={t("team.invite.linkLabel")}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button type="button" variant="outline" size="md" onClick={() => void copy(step.url)}>
                {copiedText === step.url ? t("team.invite.copiedShort") : t("team.invite.copy")}
              </Button>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="md" onClick={close}>
              {t("team.invite.done")}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
