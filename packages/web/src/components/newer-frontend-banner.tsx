import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigationType } from "react-router-dom";
import { useNewerFrontend } from "@/hooks/use-newer-frontend";
import { holdsUnstoredDraftFiles } from "@/lib/chat-draft-storage";
import { claimFrontendReload } from "@/lib/newer-frontend";
import { isReloadHeld } from "@/lib/reload-holds";
import { useVoiceCallSelect } from "@/lib/voice-conversation/call";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { IconButton } from "./ui/icon-button";

/**
 * Once the server serves a newer frontend than this page runs: a top banner
 * that offers a reload and can be dismissed, and a full load of the next page
 * the guardian opens, so the newer frontend comes in on a move they already
 * make. The app's own address changes do not count: a replaced entry, as
 * when a new chat's first send names its chat, or a move that carries work
 * for the next page. That load waits while a reload would cut something
 * short (see reload-holds.ts, plus a voice conversation, which outlives its
 * chat, and draft files storage cannot keep), and happens once per frontend,
 * so a reload that still brings the earlier one leaves the banner to it.
 *
 * `suppressed` hides the banner while the upgrade banner holds the same spot.
 */
export function NewerFrontendBanner({ suppressed }: { suppressed: boolean }) {
  const { t } = useTranslation("common");
  const scripts = useNewerFrontend();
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
    if (scripts === null || inCallRef.current || isReloadHeld() || holdsUnstoredDraftFiles()) {
      return;
    }
    // The address is already the page they opened, so a reload loads it.
    if (claimFrontendReload(scripts)) window.location.reload();
  }, [pathname, state, navigationType, scripts]);

  if (scripts === null || scripts === dismissed || suppressed) return null;

  return (
    <div className="pointer-events-none fixed top-3 left-1/2 z-50 flex w-full max-w-md -translate-x-1/2 px-3">
      <Alert
        variant="info"
        className="pointer-events-auto flex w-full items-start gap-3 px-3 py-2 shadow-1"
      >
        <div className="flex-1">
          <AlertTitle>{t("newerFrontend.title")}</AlertTitle>
          <AlertDescription className="mt-1">{t("newerFrontend.body")}</AlertDescription>
        </div>
        <Button size="sm" className="shrink-0" onClick={() => window.location.reload()}>
          {t("newerFrontend.reload")}
        </Button>
        <IconButton
          size="sm"
          label={t("newerFrontend.dismiss")}
          icon={<X />}
          onClick={() => setDismissed(scripts)}
        />
      </Alert>
    </div>
  );
}
