import { useEffect, useRef, useState } from "react";

import { RomeLogo } from "@/components/RomeLogo";
import { romeApi, type RuntimeStatus, type RuntimeView } from "@/lib/rome-api";
import { GuideShell, type StepId, type StepView } from "@/pages/guide/GuideShell";
import { type GuideMessages, guideMessagesFor } from "@/pages/guide/guide-messages";
import { StatusCard, viewOf } from "@/pages/guide/StatusCard";
import { ThisMacStep } from "@/pages/guide/ThisMacStep";
import { useDesktopLocale } from "@/pages/guide/use-desktop-locale";

// Most launches connect in well under a second. Until then the window shows
// nothing, so a quick start never flashes a "Connecting" page.
const QUIET_MS = 1000;
const LAUNCH_VIEWS: RuntimeView[] = ["connecting", "ready", "unreachable", "failed"];

function isQuiet(status: RuntimeStatus): boolean {
  return viewOf(status) === "connecting" || (status.phase === "ready" && !status.macSetup);
}

function stepsFor(status: RuntimeStatus, t: GuideMessages): StepView[] {
  const view = viewOf(status);
  const current: StepId = status.macSetup
    ? "mac"
    : view === "sign_in" ||
        view === "sign_in_ended" ||
        (view === "connecting" && !status.instanceName)
      ? "signIn"
      : "rome";
  const order: StepId[] = ["signIn", "rome", "mac"];
  const at = order.indexOf(current);
  const romeKnown = !!status.instanceName && at >= 1 && view !== "choose" && view !== "no_rome";
  return order.map((id, index) => ({
    id,
    label: id === "rome" && romeKnown && status.instanceName ? status.instanceName : t.steps[id],
    state: index < at ? "done" : index === at ? "current" : "todo",
  }));
}

/**
 * The main window's page until the Rome it opens is ready: the sign-in guide
 * on a first run, and on later launches nothing unless the Rome is slow or
 * cannot be reached. Main drives the status; once it reports ready, the
 * window moves on to the Rome itself.
 */
export function OnboardingPage() {
  const locale = useDesktopLocale();
  const t = guideMessagesFor(locale);
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  const [shown, setShown] = useState<RuntimeStatus | null>(null);
  const [mode, setMode] = useState<"launch" | "guide" | null>(null);
  const [legacyDir, setLegacyDir] = useState<string | null>(null);
  const startupRequested = useRef(false);

  useEffect(() => {
    let receivedStatus = false;
    const off = romeApi.on("runtime:status", (next) => {
      receivedStatus = true;
      setStatus(next);
      if (next.phase === "ready" && !next.macSetup) window.location.href = next.dashboardUrl;
    });

    (async () => {
      const current = await romeApi.runtime.getStatus();
      if (receivedStatus) return;
      setStatus(current);
      if (!startupRequested.current && current.phase !== "ready") {
        startupRequested.current = true;
        await romeApi.runtime.ensureReady();
      }
    })().catch(console.error);

    romeApi.cloud
      .getState()
      .then((cloud) => setLegacyDir(cloud.legacyRuntimeDir))
      .catch(console.error);

    return off;
  }, []);

  // A later launch is one that starts on a Rome it already knows. It stays
  // without steps until it needs the person for more than a retry.
  useEffect(() => {
    if (!status) return;
    const launchLike = LAUNCH_VIEWS.includes(viewOf(status)) && !status.macSetup;
    setMode((mode) => {
      if (mode === null) return launchLike && status.instanceName ? "launch" : "guide";
      return mode === "launch" && !launchLike ? "guide" : mode;
    });
  }, [status]);

  // Connecting stays off screen for its first second; the last screen holds.
  useEffect(() => {
    if (!status) return;
    if (!isQuiet(status)) {
      setShown(status);
      return;
    }
    const timer = window.setTimeout(() => setShown(status), QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  const drag = <div className="app-drag fixed inset-x-0 top-0 z-40 h-11" aria-hidden="true" />;

  if (!shown || !mode) {
    return (
      <div
        className={
          mode === "guide" ? "h-screen bg-muted dark:bg-background" : "h-screen bg-background"
        }
      >
        {drag}
      </div>
    );
  }

  if (mode === "launch" && isQuiet(shown)) {
    return (
      <div className="grid h-screen place-items-center bg-background">
        {drag}
        <RomeLogo className="size-9 text-muted-foreground/40" />
      </div>
    );
  }

  if (mode === "launch") {
    return (
      <GuideShell locale={locale}>
        <StatusCard status={shown} locale={locale} />
      </GuideShell>
    );
  }

  // Main asks for this step only where the app has it: a Mac, with its
  // permissions, and Windows, with the device switch alone.
  if (shown.macSetup && shown.phase === "ready") {
    return (
      <GuideShell locale={locale} steps={stepsFor(shown, t)} wide={!!romeApi.macPermissions}>
        <ThisMacStep api={romeApi.macPermissions} locale={locale} />
      </GuideShell>
    );
  }

  return (
    <GuideShell
      locale={locale}
      steps={stepsFor(shown, t)}
      footnote={legacyDir && viewOf(shown) === "sign_in" ? t.legacy(legacyDir) : undefined}
    >
      <StatusCard status={shown} locale={locale} />
    </GuideShell>
  );
}
