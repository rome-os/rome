import { RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigationType } from "react-router-dom";
import { useConciergeName } from "@/hooks/use-concierge";
import { useNewerFrontend } from "@/hooks/use-newer-frontend";
import { holdsUnsavedDrafts } from "@/lib/chat-draft-storage";
import { claimFrontendReload, fetchServedVersion } from "@/lib/newer-frontend";
import { isReloadHeld } from "@/lib/reload-holds";
import { cn } from "@/lib/utils";
import { useVoiceCallSelect } from "@/lib/voice-conversation/call";

/**
 * Once the server serves a newer frontend than this page runs: a capsule under
 * the page's header that names the agent and the version, offers a reload and
 * can be dismissed, and a full load of the next page
 * the guardian opens, so the newer frontend comes in on a move they already
 * make. The app's own address changes do not count: a replaced entry, as
 * when a new chat's first send names its chat, or a move that carries work
 * for the next page. That load waits while a reload would cut something
 * short (see reload-holds.ts, plus a voice conversation, which outlives its
 * chat, and draft files storage cannot keep), and happens once per frontend,
 * so a reload that still brings the earlier one leaves the banner to it.
 *
 * `suppressed` hides it while the upgrade banner is up, and a voice
 * conversation's own capsule keeps the spot while it goes on. `className`
 * places it, as the shell places that capsule.
 */
export function NewerFrontendBanner({
  suppressed,
  className,
}: {
  suppressed: boolean;
  className?: string;
}) {
  const { t } = useTranslation("common");
  const name = useConciergeName();
  const scripts = useNewerFrontend();
  // The server serving the newer frontend runs the same release.
  const version = useQuery({
    queryKey: ["newer-frontend-version", scripts] as const,
    enabled: scripts !== null,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) => fetchServedVersion(signal),
  }).data;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const inCall = useVoiceCallSelect((call) => call.active);
  const inCallRef = useRef(inCall);
  inCallRef.current = inCall;

  const { pathname, state } = useLocation();
  const navigationType = useNavigationType();
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    if (navigationType === "REPLACE" || state != null) return;
    if (scripts === null || inCallRef.current || isReloadHeld() || holdsUnsavedDrafts()) {
      return;
    }
    // The address is already the page they opened, so a reload loads it.
    if (claimFrontendReload(scripts)) window.location.reload();
  }, [pathname, state, navigationType, scripts]);

  if (scripts === null || scripts === dismissed || suppressed || inCall) return null;

  return (
    <div
      role="status"
      className={cn(
        "pointer-events-none fixed inset-x-0 z-30 flex justify-center px-3 md:left-[var(--rome-chat-left,0px)]",
        className,
      )}
    >
      <div className="pointer-events-auto flex min-w-0 max-w-full items-center gap-1 rounded-full max-sm:rounded-16 border border-border/60 bg-surface/95 py-1 pr-1 pl-1 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80 md:max-w-2xl">
        <RefreshCw aria-hidden className="ml-2 size-4 shrink-0 text-primary-text max-sm:hidden" />
        <p className="min-w-0 py-1 pl-2 text-ui text-foreground [text-wrap:pretty]">
          {version
            ? t("newerFrontend.updated", { name, version })
            : t("newerFrontend.updatedNoVersion", { name })}
          {/* A phone keeps the name and the version whole; the button says the rest. */}
          <span className="max-sm:hidden"> {t("newerFrontend.useLatest")}</span>
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="ml-1 shrink-0 rounded-full bg-primary px-3 py-1 text-ui text-primary-foreground outline-none hover:bg-primary/90 focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-ring/50"
        >
          {t("newerFrontend.reload")}
        </button>
        <button
          type="button"
          aria-label={t("newerFrontend.dismiss")}
          title={t("newerFrontend.dismiss")}
          onClick={() => setDismissed(scripts)}
          className="touch-target flex size-8 shrink-0 items-center justify-center rounded-full text-subtle-foreground hover:bg-muted hover:text-foreground"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
    </div>
  );
}
