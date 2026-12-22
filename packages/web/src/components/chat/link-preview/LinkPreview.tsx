// A link in a chat that leaves Rome, with the card core has for it shown while
// the pointer rests on it or the keyboard focuses it
// (docs/domains/chats.md#link-preview). Core decides which links have a card,
// so every such link asks, and one without a card shows nothing.

import { useQuery } from "@tanstack/react-query";
import {
  CircleCheck,
  CircleDot,
  CircleDotDashed,
  CircleSlash,
  CircleX,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Star,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  GithubChanges,
  GithubChecks,
  GithubItemStatus,
  GithubMergeState,
  GithubPerson,
  LinkPreview,
  LinkPreviewResponse,
} from "@rome/api-types/link-preview";
import { Timestamp } from "@rome-os/ui/timestamp";
import { MarkdownLink, type MarkdownLinkProps } from "@/components/markdown";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

/** How long a link's answer is used before it is asked again. */
const PREVIEW_STALE_MS = 60_000;
/** While GitHub works out whether a pull request can merge, its open card asks
 *  again this often, and stops this long after it opened. */
const CHECKING_REFETCH_MS = 2_000;
const CHECKING_FOR_MS = 12_000;

/** A link to a page outside this Rome, which core may have a card for. */
export function leavesRome(href: string | undefined): href is string {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  try {
    return new URL(href).origin !== window.location.origin;
  } catch {
    return false;
  }
}

export function linkPreviewQuery(href: string) {
  return {
    queryKey: ["link-preview", href],
    queryFn: () =>
      fetchJson<LinkPreviewResponse>(`/api/link-preview?url=${encodeURIComponent(href)}`, {
        fallback: "Link preview failed",
      }),
    staleTime: PREVIEW_STALE_MS,
    retry: false,
  };
}

/** `MarkdownLink` for a link that leaves Rome, with its card. */
export function LinkWithPreview(props: MarkdownLinkProps & { href: string }) {
  const [open, setOpen] = useState(false);
  // Asked only once the pointer has rested on the link, never as it is drawn,
  // and kept after so the card can fade out.
  const [asked, setAsked] = useState(false);
  // A tap focuses the link, and focus opens the card: a touch opens nothing,
  // and the link opens as before.
  const touched = useRef(false);
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next && touched.current) return;
        setOpen(next);
        if (next) setAsked(true);
      }}
    >
      <HoverCardTrigger asChild>
        <span
          onPointerDown={(event) => {
            touched.current = event.pointerType === "touch";
          }}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") touched.current = false;
          }}
        >
          <MarkdownLink {...props} />
        </span>
      </HoverCardTrigger>
      {asked && <PreviewContent href={props.href} open={open} />}
    </HoverCard>
  );
}

/** The card for `href`, drawn only when core has one. */
function PreviewContent({ href, open }: { href: string; open: boolean }) {
  const checkUntil = useMemo(() => (open ? Date.now() + CHECKING_FOR_MS : 0), [open]);
  // Enabled while open, so opening the card again reads a stale answer again.
  const { data } = useQuery({
    ...linkPreviewQuery(href),
    enabled: open,
    refetchInterval: ({ state }) => {
      const answer = state.data?.preview;
      const checking = answer?.kind === "github_pull" && answer.merge === "checking";
      return checking && Date.now() < checkUntil ? CHECKING_REFETCH_MS : false;
    },
  });
  const preview = data?.preview ?? null;
  if (!preview) return null;
  return (
    <HoverCardContent data-link-preview={preview.kind}>
      <LinkPreviewCard preview={preview} />
    </HoverCardContent>
  );
}

export function LinkPreviewCard({ preview }: { preview: LinkPreview }) {
  switch (preview.kind) {
    case "github_issue":
    case "github_pull":
      return (
        <>
          <Title>{preview.title}</Title>
          <Aux>
            {preview.repo} #{preview.number}
          </Aux>
          <Byline person={preview.author} at={preview.createdAt} />
          <div className="flex items-center gap-2">
            <StatusBadge status={preview.status} pull={preview.kind === "github_pull"} />
            {preview.changes && <Changes changes={preview.changes} />}
          </div>
          <Standing checks={preview.checks} merge={preview.merge} />
        </>
      );
    case "github_commit":
      return (
        <>
          <Title>{preview.title}</Title>
          <Aux className="flex items-center gap-1">
            <GitCommitHorizontal aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 truncate">
              {preview.repo}@{preview.sha.slice(0, 7)}
            </span>
          </Aux>
          <Byline person={preview.author} at={preview.committedAt} />
          {preview.changes && <Changes changes={preview.changes} />}
        </>
      );
    case "github_repo":
      return <RepoCard preview={preview} />;
  }
}

function RepoCard({ preview }: { preview: Extract<LinkPreview, { kind: "github_repo" }> }) {
  const { t, i18n } = useTranslation("chat");
  const stars = new Intl.NumberFormat(i18n.language, { notation: "compact" }).format(preview.stars);
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <PersonAvatar name={preview.repo} url={preview.ownerAvatarUrl} />
        <Title className="min-w-0 truncate">{preview.repo}</Title>
        {preview.private && (
          <Badge variant="outline" className="shrink-0">
            {t("linkPreview.private")}
          </Badge>
        )}
      </div>
      {preview.description && <Aux className="line-clamp-3">{preview.description}</Aux>}
      <Aux className="flex items-center gap-3">
        <span
          className="flex items-center gap-1"
          aria-label={t("linkPreview.stars", { count: preview.stars })}
        >
          <Star aria-hidden className="size-3.5" />
          {stars}
        </span>
        {preview.language && <span>{preview.language}</span>}
      </Aux>
    </>
  );
}

function Title({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={cn("line-clamp-3 text-section break-words text-foreground", className)}>
      {children}
    </p>
  );
}

function Aux({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("text-aux break-words text-muted-foreground", className)}>{children}</div>
  );
}

function PersonAvatar({ name, url }: { name: string; url: string | null }) {
  return (
    <Avatar size="sm" className="size-5">
      {url && <AvatarImage src={url} alt="" />}
      <AvatarFallback className="text-aux">{name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

function Byline({ person, at }: { person: GithubPerson | null; at: string }) {
  return (
    <Aux className="flex min-w-0 items-center gap-1">
      {person && (
        <>
          <PersonAvatar name={person.name} url={person.avatarUrl} />
          <span className="min-w-0 truncate">{person.name}</span>
          <span aria-hidden>·</span>
        </>
      )}
      <Timestamp value={at} format="relative" className="shrink-0" />
    </Aux>
  );
}

/** The lines added and removed, as GitHub shows them: +12 in green, −3 in red. */
function Changes({ changes }: { changes: GithubChanges }) {
  const { t, i18n } = useTranslation("chat");
  const number = new Intl.NumberFormat(i18n.language);
  const additions = number.format(changes.additions);
  const deletions = number.format(changes.deletions);
  return (
    <span data-changes className="flex shrink-0 items-center gap-2 text-aux tabular-nums">
      <span className="sr-only">
        {t("linkPreview.changes", { count: changes.additions, additions, deletions })}
      </span>
      <span aria-hidden className="text-success-fg">
        +{additions}
      </span>
      <span aria-hidden className="text-destructive-fg">
        −{deletions}
      </span>
    </span>
  );
}

const CHECKS: Record<GithubChecks, { icon: LucideIcon; tone: string }> = {
  passed: { icon: CircleCheck, tone: "text-success-fg" },
  failed: { icon: CircleX, tone: "text-destructive-fg" },
  running: { icon: CircleDotDashed, tone: "text-warning-fg" },
};

const MERGE: Record<GithubMergeState, { icon: LucideIcon; tone: string }> = {
  ready: { icon: GitMerge, tone: "text-success-fg" },
  conflicts: { icon: TriangleAlert, tone: "text-destructive-fg" },
  changes_requested: { icon: CircleSlash, tone: "text-destructive-fg" },
  review_required: { icon: CircleSlash, tone: "text-warning-fg" },
  behind: { icon: CircleSlash, tone: "text-warning-fg" },
  blocked: { icon: CircleSlash, tone: "text-warning-fg" },
  checking: { icon: CircleDotDashed, tone: "text-muted-foreground" },
};

/** An open pull request's CI checks and whether it can merge. */
function Standing({ checks, merge }: { checks?: GithubChecks; merge?: GithubMergeState }) {
  const { t } = useTranslation("chat");
  if (!checks && !merge) return null;
  return (
    <Aux className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {checks && (
        <span data-checks={checks} className="flex items-center gap-1">
          <Mark {...CHECKS[checks]} />
          {t(`linkPreview.checks.${checks}`)}
        </span>
      )}
      {merge && (
        <span data-merge={merge} className="flex items-center gap-1">
          <Mark {...MERGE[merge]} />
          {t(`linkPreview.merge.${merge}`)}
        </span>
      )}
    </Aux>
  );
}

function Mark({ icon: Icon, tone }: { icon: LucideIcon; tone: string }) {
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />;
}

const STATUS: Record<
  GithubItemStatus,
  { variant: "success" | "info" | "destructive" | "muted"; issue: LucideIcon; pull: LucideIcon }
> = {
  open: { variant: "success", issue: CircleDot, pull: GitPullRequest },
  draft: { variant: "muted", issue: CircleDot, pull: GitPullRequestDraft },
  merged: { variant: "info", issue: CircleCheck, pull: GitMerge },
  closed: { variant: "destructive", issue: CircleCheck, pull: GitPullRequestClosed },
  completed: { variant: "info", issue: CircleCheck, pull: CircleCheck },
  not_planned: { variant: "muted", issue: CircleSlash, pull: CircleSlash },
};

function StatusBadge({ status, pull }: { status: GithubItemStatus; pull: boolean }) {
  const { t } = useTranslation("chat");
  const { variant, issue, pull: pullIcon } = STATUS[status];
  const Icon = pull ? pullIcon : issue;
  return (
    <Badge variant={variant} data-status={status} className="gap-1">
      <Icon aria-hidden className="size-3.5" />
      {t(`linkPreview.status.${status}`)}
    </Badge>
  );
}
