import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Copy, Folder, Link2, TriangleAlert, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { AgentAvatar } from "@/components/chat/AgentAvatar";
import { SHARE_ROW_TILE, ShareFileList } from "@/components/chat/ShareFileList";
import { ShareLinkList } from "@/components/chat/ShareLinkList";
import {
  ChatApiError,
  createShare,
  getSession,
  listShareFiles,
  listShares,
  revokeShare,
  type ShareSummary,
} from "@/lib/chat-api";
import { useAppsList } from "@/hooks/use-apps";
import { useFreeCells, type WidgetPlacement } from "@/pages/free/use-free-cells";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { cn } from "@/lib/utils";

function shareableWidgets(placements: WidgetPlacement[]): WidgetPlacement[] {
  return [...placements]
    .filter((p) => p.type === "app" || p.type === "projects")
    .sort((a, b) => a.order - b.order);
}

/** The tiles a new link includes until its owner changes them: the apps. */
function defaultIncluded(widgets: WidgetPlacement[]): Set<string> {
  return new Set(widgets.filter((w) => w.type !== "projects").map((w) => w.id));
}

// The panel shown while picking turns to share. Turn selection itself lives on
// the MessageList (inline checkboxes); this panel configures which workspace
// panels ride along, mints the link, and lists/revokes existing ones. It takes
// the composer's place so the whole flow stays on the chat surface.
export function ShareBar({
  sessionId,
  selectedTurnIds,
  agentName,
  onExit,
}: {
  sessionId: string;
  selectedTurnIds: string[];
  /** The name the chat shows for its agent, which the shared page shows too. */
  agentName?: string;
  onExit: () => void;
}) {
  const { t } = useTranslation("chat");
  const { confirm, dialog } = useConfirm();
  const { placements } = useFreeCells();
  const { apps } = useAppsList();
  const widgets = useMemo(() => shareableWidgets(placements), [placements]);
  const appById = useMemo(() => new Map((apps ?? []).map((a) => [a.id, a])), [apps]);

  // App tiles start included. A project tile starts left out: it exposes every
  // file in the project, so its owner opts in.
  const [selectedWidgets, setSelectedWidgets] = useState<Set<string>>(() =>
    defaultIncluded(widgets),
  );
  const [shares, setShares] = useState<ShareSummary[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The link just made, and the choices it was made with.
  const [created, setCreated] = useState<{ url: string; choices: string } | null>(null);
  const [linksOpen, setLinksOpen] = useState(false);
  const linksId = useId();
  // Which URL was last copied, so each copy affordance shows its own check.
  const { copiedText: copiedUrl, copy } = useCopyFeedback();
  // The session's project path — shown on the Projects row so the guardian sees
  // exactly which project a workspace share exposes (the backend scopes to it).
  const [projectPath, setProjectPath] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSession(sessionId)
      .then((session) => {
        if (!cancelled) setProjectPath(session?.projectPath ?? session?.projectName ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // Keep widget toggles in sync if the layout changes while the panel is open.
  useEffect(() => {
    setSelectedWidgets(defaultIncluded(widgets));
  }, [widgets]);

  const refreshShares = useCallback(() => {
    listShares(sessionId)
      .then(setShares)
      .catch(() => {});
  }, [sessionId]);

  useEffect(() => {
    refreshShares();
  }, [refreshShares]);

  const toggleWidget = useCallback((id: string) => {
    setSelectedWidgets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The files the picked turns link. Each starts included. What the owner took
  // out stays out while they pick more turns.
  const filesQuery = useQuery({
    queryKey: ["chat-share-files", sessionId, selectedTurnIds],
    queryFn: () => listShareFiles(sessionId, selectedTurnIds),
    enabled: selectedTurnIds.length > 0,
    placeholderData: keepPreviousData,
    // A file may have changed or gone since share mode was last open.
    gcTime: 0,
  });
  const files = useMemo(
    // A failed read keeps the list before, whose files no one can see or take off.
    () => (selectedTurnIds.length > 0 && !filesQuery.isError ? (filesQuery.data ?? []) : []),
    [selectedTurnIds.length, filesQuery.isError, filesQuery.data],
  );
  const [leftFiles, setLeftFiles] = useState<ReadonlySet<string>>(new Set());
  const includedFiles = useMemo(
    () => files.filter((file) => file.reason === null && !leftFiles.has(file.id)).map((f) => f.id),
    [files, leftFiles],
  );
  // Until the list is the picked turns' own, a link could miss a file it should carry.
  const filesPending = filesQuery.isFetching || filesQuery.isPlaceholderData;
  const refetchFiles = filesQuery.refetch;
  const toggleFile = useCallback((id: string) => {
    setLeftFiles((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  // Another pick makes another link, so the one just made no longer stands for it.
  const choices = JSON.stringify([
    selectedTurnIds,
    includedFiles,
    widgets.filter((w) => selectedWidgets.has(w.id)).map((w) => w.id),
  ]);
  const createdUrl = created?.choices === choices ? created.url : null;

  const handleCopy = useCallback(
    (url: string) => {
      void copy(url);
    },
    [copy],
  );

  const handleCreate = useCallback(async () => {
    if (selectedTurnIds.length === 0) return;
    setCreating(true);
    setError(null);
    try {
      const layout = widgets.filter((w) => selectedWidgets.has(w.id));
      const result = await createShare(sessionId, {
        turnIds: selectedTurnIds,
        layout,
        agentName,
        files: includedFiles,
      });
      const url = `${window.location.origin}${result.url}`;
      setCreated({ url, choices });
      handleCopy(url);
      refreshShares();
    } catch (err) {
      // A file changed since it was listed: no link was made, and the list says why.
      if (err instanceof ChatApiError && err.status === 422) {
        setError(t("share.filesChanged"));
        void refetchFiles();
        return;
      }
      setError(
        err instanceof ChatApiError && err.message
          ? err.message
          : t("share.createError", "Couldn't create the link."),
      );
    } finally {
      setCreating(false);
    }
  }, [
    sessionId,
    selectedTurnIds,
    agentName,
    selectedWidgets,
    widgets,
    includedFiles,
    choices,
    refetchFiles,
    handleCopy,
    refreshShares,
    t,
  ]);

  const handleRevoke = useCallback(
    async (share: ShareSummary) => {
      const revoked = await revokeShare(share.id).then(
        () => true,
        () => false,
      );
      if (revoked) setCreated((made) => (made?.url.endsWith(share.url) ? null : made));
      refreshShares();
    },
    [refreshShares],
  );

  const count = selectedTurnIds.length;

  return (
    <div className="max-h-[calc(var(--rome-viewport-height)-9rem)] overflow-y-auto rounded-16 border border-border bg-surface/95 p-4 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80">
      {/* Header */}
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <h2 className="text-section text-foreground">
            {t("share.createTitle", "Create a share link")}
          </h2>
          <p className="text-ui text-muted-foreground">{t("share.selectedCount", { count })}</p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onExit}
          aria-label={t("share.cancel", "Cancel")}
        >
          <X className="size-4" />
        </Button>
      </div>

      {/* What goes along with the messages. */}
      <div className="mt-2 divide-y divide-border-subtle">
        {widgets.map((widget) => {
          const on = selectedWidgets.has(widget.id);
          const isProjects = widget.type === "projects";
          const app = widget.targetId ? appById.get(widget.targetId) : undefined;
          const label = isProjects
            ? t("share.projectsTitle", "Project workspace")
            : (app?.displayName ??
              widget.targetId ??
              t("nav.apps", { ns: "common", defaultValue: "App" }));
          const desc = isProjects
            ? t("share.projectsDesc", "All files and settings in the linked project.")
            : t("share.appDesc", "Interactive for visitors. The app must be public.");
          return (
            <div key={widget.id} className="flex items-center gap-3 py-2">
              {isProjects ? (
                <div className={SHARE_ROW_TILE}>
                  <Folder className="size-4" />
                </div>
              ) : (
                <AgentAvatar iconUrl={app?.iconUrl} label={label} />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span
                    className={`text-ui text-foreground ${isProjects ? "shrink-0" : "truncate"}`}
                  >
                    {label}
                  </span>
                  {isProjects && projectPath && (
                    <span
                      className="truncate font-mono text-aux text-muted-foreground"
                      title={projectPath}
                    >
                      {projectPath}
                    </span>
                  )}
                </div>
                {isProjects && on ? (
                  <div className="flex items-start gap-1 text-aux text-destructive">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                    <span>{t("share.projectsDanger")}</span>
                  </div>
                ) : (
                  <div className="text-aux text-muted-foreground">{desc}</div>
                )}
              </div>
              <Switch
                checked={on}
                onCheckedChange={() => toggleWidget(widget.id)}
                aria-label={label}
              />
            </div>
          );
        })}
        <ShareFileList
          files={files}
          left={leftFiles}
          onToggle={toggleFile}
          disabled={creating}
          failed={filesQuery.isError && !filesQuery.isFetching}
          onRetry={() => void refetchFiles()}
        />
      </div>

      {error && <p className="mt-3 text-ui text-destructive">{error}</p>}

      {createdUrl ? (
        <div className="mt-3">
          <p role="status" className="flex items-center gap-1 text-ui text-foreground">
            <Check className="size-4 shrink-0 text-primary-text" aria-hidden="true" />
            {t("share.created")}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Input
              readOnly
              value={createdUrl}
              aria-label={t("share.linkAddress")}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1"
            />
            {/* It stands where Create link was, and takes its focus. */}
            <Button autoFocus onClick={() => handleCopy(createdUrl)}>
              {copiedUrl === createdUrl ? (
                <Check data-icon="inline-start" className="size-4" />
              ) : (
                <Copy data-icon="inline-start" className="size-4" />
              )}
              {copiedUrl === createdUrl ? t("share.copied", "Copied") : t("share.copy", "Copy")}
            </Button>
          </div>
        </div>
      ) : null}

      {!createdUrl || shares.length > 0 ? (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row-reverse sm:items-center">
          {createdUrl ? null : (
            <Button
              className="w-full sm:ml-auto sm:w-auto"
              onClick={() => void handleCreate()}
              disabled={count === 0 || creating || filesPending}
            >
              <Link2 data-icon="inline-start" className="size-4" />
              {creating ? t("share.creating", "Creating…") : t("share.create", "Create link")}
            </Button>
          )}
          {shares.length > 0 ? (
            <Button
              variant="ghost"
              data-share-links-toggle
              aria-expanded={linksOpen}
              aria-controls={linksId}
              onClick={() => setLinksOpen((was) => !was)}
              className="-mx-2 justify-start px-2 text-muted-foreground sm:mr-auto"
            >
              {t("share.existingHeading", "Active links")}
              <Badge variant="muted" shape="pill">
                {shares.length}
              </Badge>
              <ChevronDown
                className={cn(
                  "size-4 transition-transform max-sm:ml-auto",
                  linksOpen && "rotate-180",
                )}
                aria-hidden="true"
              />
            </Button>
          ) : null}
        </div>
      ) : null}

      {linksOpen && shares.length > 0 ? (
        <ShareLinkList
          id={linksId}
          shares={shares}
          copiedUrl={copiedUrl}
          onCopy={handleCopy}
          onRevoke={(share) =>
            confirm(
              {
                title: t("share.revokeTitle"),
                description: t("share.revokeBody"),
                confirmLabel: t("share.revoke", "Revoke"),
              },
              () => void handleRevoke(share),
            )
          }
        />
      ) : null}
      {dialog}
    </div>
  );
}
