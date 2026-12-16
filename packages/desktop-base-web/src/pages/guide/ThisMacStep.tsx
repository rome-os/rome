import { type ReactNode, useEffect, useState } from "react";
import { Bell, Check, Laptop, Loader2, Mic, MousePointerClick, TextCursor } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  type DesktopLocale,
  type DeviceStatus,
  type MacPermissionId,
  type MacPermissions,
  romeApi,
} from "@/lib/rome-api";
import { Body, Heading } from "./GuideShell";
import { guideMessagesFor } from "./guide-messages";

type RowState = "off" | "waiting" | "on" | "denied";
type MacPermissionsApi = NonNullable<typeof romeApi.macPermissions>;

/** One row's state as the guide shows it. */
function rowState(id: MacPermissionId, permissions: MacPermissions): RowState {
  if (id === "notifications") {
    return permissions.notificationsRequested ? "on" : "off";
  }
  const state = permissions[id];
  return state === "on" || state === "waiting" || state === "denied" ? state : "off";
}

function RowControl({
  state,
  locale,
  busy,
  onTurnOn,
  onOpenSettings,
}: {
  state: RowState;
  locale: DesktopLocale;
  busy: boolean;
  onTurnOn(): void;
  onOpenSettings(): void;
}) {
  const t = guideMessagesFor(locale).mac;
  if (state === "waiting") {
    return (
      <span
        className="flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground"
        role="status"
      >
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        {t.waiting}
      </span>
    );
  }
  if (state === "on") {
    return (
      <span
        className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground"
        role="status"
      >
        <Check
          className="size-3.5 text-emerald-600 dark:text-emerald-400"
          strokeWidth={2.5}
          aria-hidden="true"
        />
        {t.on}
      </span>
    );
  }
  if (state === "denied") {
    return (
      <span className="flex flex-col items-end gap-1.5">
        <span className="whitespace-nowrap text-xs text-muted-foreground" role="status">
          {t.denied}
        </span>
        <Button variant="outline" size="sm" disabled={busy} onClick={onOpenSettings}>
          {t.openSettings}
        </Button>
      </span>
    );
  }
  return (
    <Button variant="outline" size="sm" className="min-w-16" disabled={busy} onClick={onTurnOn}>
      {t.turnOn}
    </Button>
  );
}

function Row({
  icon: Icon,
  title,
  body,
  control,
}: {
  icon: typeof Bell;
  title: string;
  body: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 py-3">
      <Icon
        className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{body}</p>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

const icons = {
  computerUse: MousePointerClick,
  notifications: Bell,
  microphone: Mic,
  shareSelection: TextCursor,
};

/**
 * Step 3: what Rome may do on this computer. The switch shows the device as it
 * is, on after sign-in, and turns it off or on. On a Mac, `api` adds the system
 * permissions below it; Windows asks for none. Every row can be left for later.
 */
export function ThisMacStep({ api, locale }: { api?: MacPermissionsApi; locale: DesktopLocale }) {
  const t = guideMessagesFor(locale).mac;
  const [permissions, setPermissions] = useState<MacPermissions>();
  const [device, setDevice] = useState<DeviceStatus>({ state: "off" });
  const [busy, setBusy] = useState<MacPermissionId | "device" | "complete">();
  const [failure, setFailure] = useState<"loadFailed" | "actionFailed" | "continueFailed">();

  useEffect(() => {
    if (!api) return;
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

  useEffect(() => {
    let live = false;
    const off = romeApi.on("device:status", (next) => {
      live = true;
      setDevice(next);
    });
    void romeApi.device
      .get()
      .then((next) => {
        if (!live) setDevice(next);
      })
      .catch(console.error);
    return () => {
      live = true;
      off();
    };
  }, []);

  async function run(action: MacPermissionId | "device" | "complete", fn: () => Promise<unknown>) {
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

  const deviceOn = device.state !== "off" && device.state !== "disabled";
  const row = (id: MacPermissionId) => {
    if (!api || !permissions) return null;
    const { title, body } = t.perms[id];
    return (
      <Row
        key={id}
        icon={icons[id]}
        title={title}
        body={body}
        control={
          <RowControl
            state={rowState(id, permissions)}
            locale={locale}
            busy={!!busy}
            onTurnOn={() => void run(id, () => api.request(id))}
            onOpenSettings={() => void run(id, () => api.openSystemSettings(id))}
          />
        }
      />
    );
  };
  const connection =
    device.state === "connected"
      ? t.use.connected(device.name)
      : device.state === "connecting"
        ? t.use.connecting
        : device.state === "offline"
          ? t.use.offline(device.name)
          : null;

  return (
    <>
      <Heading>{t.title}</Heading>
      <Body>{t.body}</Body>

      <section className="mt-5 rounded-xl bg-muted/60 px-4 dark:bg-background/50">
        <div className="flex items-start gap-3 py-4">
          <Laptop className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <h2 id="this-mac-use" className="text-sm font-medium">
              {t.use.title}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t.use.body}</p>
            {connection && (
              <p
                className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
                role="status"
              >
                <span
                  className={
                    device.state === "connected"
                      ? "size-1.5 rounded-full bg-emerald-500"
                      : "size-1.5 rounded-full bg-muted-foreground/50"
                  }
                  aria-hidden="true"
                />
                {connection}
              </p>
            )}
          </div>
          <Switch
            aria-labelledby="this-mac-use"
            className="mt-0.5"
            checked={deviceOn}
            disabled={device.state === "off" || busy === "device"}
            onCheckedChange={(enabled) =>
              void run("device", () => romeApi.device.setEnabled(enabled))
            }
          />
        </div>
        {api && deviceOn && permissions?.computerUseAvailable !== false && (
          <div className="ml-7 border-t">{row("computerUse")}</div>
        )}
      </section>

      {api && (
        <section className="mt-3 divide-y rounded-xl bg-muted/60 px-4 dark:bg-background/50">
          {row("notifications")}
          {row("microphone")}
          {row("shareSelection")}
        </section>
      )}

      {failure && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {t[failure]}
        </p>
      )}

      <div className="mt-5 flex justify-end">
        <Button
          size="lg"
          className="px-6"
          disabled={busy === "complete"}
          onClick={() => void run("complete", () => romeApi.onboarding.completeMacSetup("open"))}
        >
          {busy === "complete" && <Loader2 className="animate-spin" aria-hidden="true" />}
          {t.done}
        </Button>
      </div>
    </>
  );
}
