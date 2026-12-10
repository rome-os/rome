import { useEffect, useState } from "react";
import { Bell, ChevronDown, Loader2, Mic, MousePointerClick, TextCursor } from "lucide-react";
import { RomeLogo } from "@/components/RomeLogo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  type DesktopLocale,
  type MacPermissionId,
  type MacPermissions,
  type MacSetupAction,
  NOTIFICATIONS_ENABLED_KEY,
  romeApi,
} from "@/lib/rome-api";
import { macSetupMessages } from "./mac-setup-messages";

const icons = {
  notifications: Bell,
  microphone: Mic,
  shareSelection: TextCursor,
  computerUse: MousePointerClick,
};

export function MacSetup({ api }: { api: NonNullable<typeof romeApi.macPermissions> }) {
  const [locale, setLocale] = useState<DesktopLocale>("en");
  const [permissions, setPermissions] = useState<MacPermissions>();
  const [busy, setBusy] = useState<MacPermissionId | "complete">();
  const [failure, setFailure] = useState<"loadFailed" | "actionFailed" | "continueFailed">();
  const t = macSetupMessages[locale];

  useEffect(() => {
    let live = false;
    const off = romeApi.on("locale:changed", (next) => {
      live = true;
      setLocale(next);
    });
    void romeApi.locale
      .get()
      .then((next) => {
        if (!live) setLocale(next);
      })
      .catch(console.error);
    return () => {
      live = true;
      off();
    };
  }, []);

  useEffect(() => {
    let live = false;
    const off = romeApi.on("macPermissions:changed", (next) => {
      live = true;
      setPermissions(next);
    });
    void api
      .getAll()
      .then((next) => {
        if (!live) setPermissions(next);
      })
      .catch(() => {
        if (!live) setFailure("loadFailed");
      });
    return () => {
      live = true;
      off();
    };
  }, [api]);

  async function run(action: MacPermissionId | "complete", fn: () => Promise<void>) {
    setBusy(action);
    setFailure(undefined);
    try {
      await fn();
    } catch {
      setFailure(action === "complete" ? "continueFailed" : "actionFailed");
    } finally {
      setBusy(undefined);
    }
  }

  function permission(id: MacPermissionId) {
    const Icon = icons[id];
    const state = permissions?.[id];
    const notificationsEnabled = permissions?.notificationsPreference === true;
    const toggle = id === "notifications" || id === "microphone";
    const { title, description } = t.permissions[id];
    const openSettings = () => void run(id, () => api.openSystemSettings(id));
    const request = () => void run(id, () => api.request(id));
    const changePermission = (checked: boolean) => {
      if (id === "notifications" && !checked) {
        void run(id, async () => {
          await romeApi.settings.set(NOTIFICATIONS_ENABLED_KEY, "false");
          setPermissions(await api.getAll());
        });
      } else {
        request();
      }
    };

    return (
      <div className="flex min-h-16 items-center gap-3 border-b py-3 last:border-b-0">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
          <Icon className="size-[18px]" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={`${id}-title`} className="text-sm font-medium">
            {title}
          </h2>
          <p id={`${id}-description`} className="mt-0.5 text-xs text-muted-foreground">
            {description}
          </p>
          {id === "notifications" && notificationsEnabled && state === "unknown" && (
            <button
              type="button"
              disabled={!!busy}
              onClick={openSettings}
              className="mt-0.5 text-left text-xs text-muted-foreground underline underline-offset-2"
            >
              {t.notificationsUnknown}
            </button>
          )}
        </div>
        {state && (
          <div className="flex max-w-[42%] shrink-0 flex-col items-end gap-1 text-right">
            {state === "denied" ? (
              <>
                <span className="text-xs text-muted-foreground" role="status">
                  {t.denied}
                </span>
                <Button variant="outline" size="sm" disabled={!!busy} onClick={openSettings}>
                  {t.openSettings}
                </Button>
              </>
            ) : (
              <>
                {state === "waiting" && (
                  <Badge className="whitespace-normal" variant="secondary" role="status">
                    {t.waiting}
                  </Badge>
                )}
                {toggle ? (
                  <Switch
                    aria-labelledby={`${id}-title`}
                    aria-describedby={`${id}-description`}
                    checked={id === "notifications" ? notificationsEnabled : state === "on"}
                    disabled={!!busy || state === "waiting"}
                    onCheckedChange={changePermission}
                  />
                ) : state === "on" ? (
                  <Badge variant="success" role="status">
                    {t.on}
                  </Badge>
                ) : state !== "waiting" ? (
                  <Button variant="outline" size="sm" disabled={!!busy} onClick={request}>
                    {t.enable}
                  </Button>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  const complete = (action: MacSetupAction) =>
    void run("complete", () => romeApi.onboarding.completeMacSetup(action));
  return (
    <div lang={locale} className="min-h-screen bg-background px-6 pb-8 pt-16 text-foreground">
      <div className="app-drag fixed inset-x-0 top-0 z-50 h-10" aria-hidden="true" />
      <div className="mx-auto max-w-[520px]">
        <header className="mb-6 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <RomeLogo className="size-5" />
            <span className="text-sm font-semibold tracking-tight">Rome</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void romeApi.settings.openWindow().catch(console.error)}
          >
            {t.settings}
          </Button>
        </header>
        <main>
          <p className="text-xs text-muted-foreground">{t.step}</p>
          <h1 className="my-2 text-3xl tracking-tight">{t.title}</h1>
          <p className="mb-2 text-sm text-muted-foreground">{t.description}</p>
          <div aria-busy={!permissions && failure !== "loadFailed"}>
            <div>
              {permission("notifications")}
              {permission("microphone")}
            </div>
            <details open className="group border-t pt-3">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm [&::-webkit-details-marker]:hidden">
                <span>{t.more}</span>
                <ChevronDown
                  className="size-4 text-muted-foreground group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <p className="mt-1 text-xs text-muted-foreground">{t.moreDescription}</p>
              <div className="mt-1">
                {permission("shareSelection")}
                {permissions?.computerUseAvailable !== false && permission("computerUse")}
              </div>
            </details>
          </div>
          {failure && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {t[failure]}
            </p>
          )}
          <footer className="mt-5 flex items-center justify-between">
            <Button variant="ghost" disabled={busy === "complete"} onClick={() => complete("skip")}>
              {t.skip}
            </Button>
            <Button disabled={busy === "complete"} onClick={() => complete("open")}>
              {busy === "complete" && <Loader2 className="animate-spin" aria-hidden="true" />}
              {t.openRome}
            </Button>
          </footer>
        </main>
      </div>
    </div>
  );
}
