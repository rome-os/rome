import { useEffect, useState } from "react";
import { ChevronRight, Loader2 } from "lucide-react";

import { RomeLogo } from "@/components/RomeLogo";
import { Button } from "@/components/ui/button";
import {
  type CloudInstance,
  type DesktopLocale,
  errorMessage,
  romeApi,
  type RuntimeStatus,
  type RuntimeView,
} from "@/lib/rome-api";
import { Actions, AppIcon, Body, Heading } from "./GuideShell";
import { guideMessages } from "./guide-messages";

/** What to show for a status: older main processes send no `view`. */
export function viewOf(status: RuntimeStatus): RuntimeView {
  if (status.view) return status.view;
  switch (status.phase) {
    case "ready":
      return "ready";
    case "failed":
      return "failed";
    case "waiting_for_user":
      return status.primaryAction === "sign_in"
        ? "sign_in"
        : status.primaryAction === "choose_instance"
          ? "choose"
          : "stopped";
    default:
      return "connecting";
  }
}

function AccountLine({
  locale,
  onError,
}: {
  locale: DesktopLocale;
  onError(message: string): void;
}) {
  const t = guideMessages[locale];
  return (
    <p className="mt-8 text-xs text-muted-foreground">
      {t.notYou}{" "}
      <button
        type="button"
        className="underline-offset-2 hover:text-foreground hover:underline"
        onClick={() => {
          romeApi.cloud.signOut().catch((err) => onError(errorMessage(err)));
        }}
      >
        {t.signOut}
      </button>
    </p>
  );
}

function Chooser({
  locale,
  instances,
  onError,
}: {
  locale: DesktopLocale;
  instances: CloudInstance[] | null;
  onError(message: string): void;
}) {
  const t = guideMessages[locale];
  const [busy, setBusy] = useState(false);
  if (!instances) {
    return (
      <p className="mt-7 flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        {t.choose.loading}
      </p>
    );
  }
  return (
    <div className="mt-7 space-y-2">
      {instances.map((instance) => (
        <button
          key={instance.id}
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            romeApi.runtime
              .chooseInstance(instance.id)
              .catch((err) => onError(errorMessage(err)))
              .finally(() => setBusy(false));
          }}
          className="flex w-full items-center gap-3 rounded-lg border bg-card px-4 py-3 text-left transition-colors hover:bg-accent disabled:opacity-50"
        >
          <RomeLogo className="size-5 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{instance.name}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {instance.origin.replace(/^https?:\/\//, "")}
            </span>
          </span>
          {instance.status !== "running" && (
            <span className="text-xs text-muted-foreground">{t.choose.stopped}</span>
          )}
          <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

/**
 * Steps 1 and 2 of the guide: sign in, then pick or wait on a Rome. Main drives
 * the status; this card words it in the app's language and forwards choices.
 */
export function StatusCard({ status, locale }: { status: RuntimeStatus; locale: DesktopLocale }) {
  const t = guideMessages[locale];
  const view = viewOf(status);
  const name = status.instanceName ?? t.yourRome;
  const [signingIn, setSigningIn] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [instances, setInstances] = useState<CloudInstance[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const listing =
    view === "choose" || view === "stopped" || view === "unreachable" || view === "failed";
  useEffect(() => {
    if (!listing) return;
    let live = true;
    romeApi.cloud
      .listInstances()
      .then((next) => {
        if (live) setInstances(next);
      })
      .catch(() => {
        if (live) setInstances([]);
      });
    return () => {
      live = false;
    };
  }, [listing]);

  useEffect(() => {
    setChoosing(false);
    setSigningIn(false);
    setError(null);
  }, [view]);

  const signIn = () => {
    setError(null);
    setSigningIn(true);
    romeApi.cloud
      .signIn()
      // On success the browser screen stays until main moves past sign-in.
      .catch((err) => {
        setSigningIn(false);
        const message = errorMessage(err);
        if (!/cancelled/i.test(message)) setError(message);
      });
  };
  const openCloud = () => {
    romeApi.runtime.openCloud().catch((err) => setError(errorMessage(err)));
  };
  const retry = () => {
    setError(null);
    romeApi.runtime.ensureReady().catch((err) => setError(errorMessage(err)));
  };
  const several = (instances?.length ?? 0) > 1;
  const errorLine = error && <Body tone="error">{error}</Body>;
  const account = <AccountLine locale={locale} onError={setError} />;

  if (signingIn) {
    return (
      <>
        <Heading busy>{t.browser.title}</Heading>
        <Body>{t.browser.body}</Body>
        <Actions>
          <Button variant="outline" onClick={signIn}>
            {t.browser.reopen}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              romeApi.cloud.cancelSignIn().catch(console.error);
            }}
          >
            {t.browser.cancel}
          </Button>
        </Actions>
      </>
    );
  }

  if (view === "choose" || choosing) {
    return (
      <>
        <Heading>{t.choose.title}</Heading>
        <Chooser locale={locale} instances={instances} onError={setError} />
        {errorLine}
        {account}
      </>
    );
  }

  switch (view) {
    case "sign_in":
      return (
        <div className="flex flex-col items-center text-center">
          <div className="mb-6">
            <AppIcon size={56} />
          </div>
          <Heading>{t.welcome.title}</Heading>
          <div className="w-full">
            <Actions>
              <Button size="lg" onClick={signIn}>
                {t.welcome.primary}
              </Button>
            </Actions>
          </div>
          {errorLine}
        </div>
      );
    case "sign_in_ended":
      return (
        <>
          <Heading>{t.ended.title}</Heading>
          <Actions>
            <Button size="lg" onClick={signIn}>
              {t.ended.primary}
            </Button>
          </Actions>
          {errorLine}
        </>
      );
    case "no_rome":
      return (
        <>
          <Heading>{t.noRome.title}</Heading>
          <Body>{t.noRome.body}</Body>
          <Actions>
            <Button size="lg" onClick={openCloud}>
              {t.openCloud}
            </Button>
          </Actions>
          {errorLine}
          {account}
        </>
      );
    case "provisioning":
    case "starting":
      return (
        <>
          <Heading busy>{t[view].title(name)}</Heading>
          <Body>{t[view].body}</Body>
          {account}
        </>
      );
    case "stopped":
      return (
        <>
          <Heading>{t.stopped.title(name)}</Heading>
          <Body>{t.stopped.body}</Body>
          <Actions>
            <Button size="lg" onClick={openCloud}>
              {t.openCloud}
            </Button>
            {several && (
              <Button variant="ghost" size="lg" onClick={() => setChoosing(true)}>
                {t.chooseOther}
              </Button>
            )}
          </Actions>
          {errorLine}
          {account}
        </>
      );
    case "unreachable":
    case "failed":
      return (
        <>
          <Heading>{t[view].title(name)}</Heading>
          {view === "unreachable" ? (
            <Body>{t.unreachable.body}</Body>
          ) : (
            <Body>{status.lastError ?? status.detail}</Body>
          )}
          <Actions>
            <Button size="lg" onClick={retry}>
              {t.retry}
            </Button>
            {several && (
              <Button variant="ghost" size="lg" onClick={() => setChoosing(true)}>
                {t.chooseOther}
              </Button>
            )}
          </Actions>
          {errorLine}
          {account}
        </>
      );
    default:
      return <Heading busy>{t.connecting.title(status.instanceName ?? t.romeCloud)}</Heading>;
  }
}
