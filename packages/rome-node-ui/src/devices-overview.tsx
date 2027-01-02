import { useMemo, useRef, type ReactNode } from "react";
import { Badge } from "@rome-os/ui/badge";
import { Card } from "@rome-os/ui/card";
import { cn } from "@rome-os/ui/cn";
import {
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle,
} from "@rome-os/ui/page";
import { Skeleton } from "@rome-os/ui/skeleton";
import { DeviceMenu } from "./device-manage.js";
import { platformOf } from "./format.js";
import { format, messagesFor, plural, type NodeUiMessages } from "./messages.js";
import { DeviceIcon, NavLink, useNow } from "./parts.js";
import { Sparkline } from "./sparkline.js";
import { BUCKET_MS, BUCKETS, statsByPeer, windowStart, type DeviceStats } from "./stats.js";
import type { NodeDevice, NodeDeviceManage, NodeNavigation, NodeThisDevice } from "./types.js";
import { useNodeSocket, useStats, type NodeSocket } from "./use-node-socket.js";

export interface NodeDevicesProps {
  /**
   * WebSocket URL of a backend that forwards the daemon's observation methods unchanged, such as
   * Rome Core's `/ws/node`. A new value opens a new socket.
   */
  url: string;
  /** The devices linked to the account. Activity from a device not listed here is not shown. */
  devices: NodeDevice[];
  navigation: NodeNavigation;
  /** BCP 47 tag for text, dates, and numbers. Chinese for `zh*`, English otherwise. */
  locale?: string;
  /** The computer the host page runs on. Its card comes first, and its menu connects it. */
  thisDevice?: NodeThisDevice;
  /** Rename, disconnect, and remove in each card's menu. */
  manage?: NodeDeviceManage;
  /** True while the host reads `devices`. */
  loading?: boolean;
  /** How many placeholder cards to draw while `loading`. At least one. */
  loadingCount?: number;
  /** The host's link action, under the cards, and setup content when there are no devices. */
  setup?: { action: ReactNode; empty: ReactNode };
}

/**
 * One line when the device service or its Gateway connection needs attention. A healthy
 * service shows nothing.
 */
function ServiceProblem({ socket, m }: { socket: NodeSocket; m: NodeUiMessages }) {
  const connection = socket.status?.roles.caller?.connection;
  const text =
    socket.link === "open"
      ? connection === "retrying" || connection === "revoked" || connection === "superseded"
        ? m.gateway[connection]
        : null
      : socket.link === "connecting"
        ? null
        : m.link[socket.link];
  if (!text) return null;
  return (
    <p role="status" className="text-aux text-muted-foreground">
      {text}
    </p>
  );
}

/** "3 days ago", "5 minutes ago", in `locale`. A time ahead of now reads as now. */
export function ago(iso: string, locale: string | undefined): string {
  const seconds = Math.min(0, Math.round((Date.parse(iso) - Date.now()) / 1_000));
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (seconds > -60) return rtf.format(seconds, "second");
  if (seconds > -3_600) return rtf.format(Math.ceil(seconds / 60), "minute");
  if (seconds > -86_400) return rtf.format(Math.ceil(seconds / 3_600), "hour");
  return rtf.format(Math.ceil(seconds / 86_400), "day");
}

/**
 * The devices with the computer the host page runs on as its app knows it: the app knows its
 * state before Rome Cloud does, and has it before Rome Cloud lists it.
 */
export function withThisDevice(
  devices: readonly NodeDevice[],
  thisDevice: NodeThisDevice | null | undefined,
): NodeDevice[] {
  if (!thisDevice) return [...devices];
  const { id, name, platform, state } = thisDevice;
  const status = state === "connected" ? "connected" : "not_connected";
  const isSelf = (device: NodeDevice) => device.id.toLowerCase() === id.toLowerCase();
  return devices.some(isSelf)
    ? devices.map((device) => (isSelf(device) ? { ...device, status } : device))
    : [...devices, { id, name, platform, status }];
}

/** The devices in the order a list opens with: this computer, the connected ones, then the
 *  rest, each by name. */
export function inDeviceOrder(
  devices: readonly NodeDevice[],
  thisDevice: Pick<NodeThisDevice, "id"> | null | undefined,
  locale: string | undefined,
): NodeDevice[] {
  const self = thisDevice?.id.toLowerCase();
  const isSelf = (device: NodeDevice) => device.id.toLowerCase() === self;
  const connected = (device: NodeDevice) => device.status === "connected";
  return [...devices].sort(
    (a, b) =>
      Number(!isSelf(a)) - Number(!isSelf(b)) ||
      Number(!connected(a)) - Number(!connected(b)) ||
      a.name.localeCompare(b.name, locale),
  );
}

/**
 * The device's name, platform, and when it was last active. The dot on its icon tells whether
 * it is connected, so the words say so only to a screen reader.
 */
function Identity({
  device,
  self,
  m,
  locale,
}: {
  device: NodeDevice;
  self: NodeThisDevice | undefined;
  m: NodeUiMessages;
  locale: string | undefined;
}) {
  const platform = platformOf(device.platform).label;
  // The app that connects this computer knows its state before Rome Cloud does.
  const status = self
    ? self.state === "connected"
      ? "connected"
      : "not_connected"
    : device.status;
  // This computer's own states have no dot of their own, so they stay in words.
  const selfText =
    self?.state === "connecting" || self?.state === "disabled" ? m.thisDevice[self.state] : null;
  // Tells apart devices with the same name. A connected one is active now, as its dot shows.
  const lastActive =
    status !== "connected" && !selfText && device.lastSeenAt
      ? format(m.card.lastActive, { when: ago(device.lastSeenAt, locale) })
      : null;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <DeviceIcon platform={device.platform} status={status} />
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-ui font-medium text-foreground">{device.name}</span>
          {self && (
            <Badge variant="muted" className="h-5 shrink-0">
              {m.thisDevice.label}
            </Badge>
          )}
        </span>
        <span className="block truncate text-aux text-muted-foreground">
          {[platform, selfText, lastActive].filter(Boolean).join(" · ")}
          {status && !selfText && <span className="sr-only"> {m.status[status]}</span>}
        </span>
        {device.problem && (
          <span role="alert" title={device.problem} className="block text-aux text-destructive">
            {m.card.auditUnavailable}
          </span>
        )}
        {device.needsUpdate && (
          <span className="block text-aux text-muted-foreground">{m.card.needsUpdate}</span>
        )}
      </span>
    </span>
  );
}

export interface NodeDeviceCardProps {
  device: NodeDevice;
  /** Set when `device` is the computer the host page runs on. Adds its flag and connect actions. */
  thisDevice?: NodeThisDevice;
  /** Rename, disconnect, and remove in the card's menu. */
  manage?: NodeDeviceManage;
  /** Links the card to the device's page. Without it the card is not a link. */
  navigation?: NodeNavigation;
  /** BCP 47 tag for text. Chinese for `zh*`, English otherwise. */
  locale?: string;
}

/**
 * A device's card: its name, platform, and connection. `NodeDevices` adds a line with its recent
 * commands. A host without the device service can show one on its own.
 */
export function NodeDeviceCard({
  device,
  thisDevice,
  navigation,
  manage,
  locale,
}: NodeDeviceCardProps) {
  return (
    <DeviceCard
      device={device}
      self={thisDevice}
      navigation={navigation}
      manage={manage}
      m={messagesFor(locale)}
      locale={locale}
    />
  );
}

function DeviceCard({
  device,
  self,
  navigation,
  manage,
  m,
  locale,
  chart,
}: {
  device: NodeDevice;
  self: NodeThisDevice | undefined;
  navigation: NodeNavigation | undefined;
  manage?: NodeDeviceManage;
  m: NodeUiMessages;
  locale: string | undefined;
  chart?: ReactNode;
}) {
  const menu = Boolean(manage || self);
  // The menu sits over the right edge, so the row leaves it room. A row too narrow for the
  // name and the curve drops the curve.
  const body = (
    <span className={cn("@container min-w-0 flex-1", menu && "pr-10")}>
      <span className="flex items-center gap-3">
        <Identity device={device} self={self} m={m} locale={locale} />
        {chart && <span className="hidden @sm:contents">{chart}</span>}
      </span>
    </span>
  );
  return (
    <Card className="relative gap-0 overflow-hidden py-0">
      {navigation ? (
        <NavLink
          to={navigation.href(device.id)}
          navigation={navigation}
          className="flex items-center p-3 outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50"
        >
          {body}
        </NavLink>
      ) : (
        <div className="flex items-center p-3">{body}</div>
      )}
      {menu && (
        // Over the card's link, because a control cannot nest inside a link. One line of the name's
        // text high, so the button centers on the name however many lines follow it.
        <span className="absolute top-3 right-3 flex h-lh items-center text-ui">
          <DeviceMenu device={device} self={self} manage={manage} m={m} />
        </span>
      )}
    </Card>
  );
}

/**
 * Stands in for the cards and the link action while the host reads the devices, in the same grid
 * and at the same heights, so the page draws once without jumping.
 */
function DevicesSkeleton({
  label,
  action,
  count,
}: {
  label: string;
  action: boolean;
  count: number;
}) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-6">
      <div className="grid gap-2 @xl:grid-cols-2 @6xl:grid-cols-3">
        {Array.from({ length: Math.max(1, count) }, (_, index) => (
          <Card key={index} className="gap-0 py-0">
            <span className="flex items-center gap-3 p-3">
              <Skeleton className="size-9 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3 w-16" />
              </span>
            </span>
          </Card>
        ))}
      </div>
      {action && (
        <div className="flex justify-end">
          <Skeleton className="h-[var(--control-h-sm)] w-28" />
        </div>
      )}
    </div>
  );
}

/** Holds the curve's place while the counts load, so the card does not shift when it arrives. */
const CHART_SLOT = <span aria-hidden className="h-8 w-24 shrink-0" />;

/** The device's curve. A device without commands draws an empty one. */
function chartOf(
  stats: DeviceStats | undefined,
  since: number,
  m: NodeUiMessages,
  locale: string | undefined,
) {
  const buckets =
    stats?.buckets ??
    Array.from({ length: BUCKETS }, (_, index) => ({
      start: since + index * BUCKET_MS,
      counts: { all: 0, running: 0, succeeded: 0, failed: 0, no_result: 0 },
    }));
  return (
    <Sparkline buckets={buckets} label={plural(m.card.chart, stats?.counts.all ?? 0, locale)} />
  );
}

/**
 * Keeps the order the cards had when the page first drew them, so a device that connects,
 * disconnects, or runs a command changes its card in place. A device that appears later goes last.
 */
function useFirstOrder(
  devices: NodeDevice[],
  ready: boolean,
  rank: (list: NodeDevice[]) => NodeDevice[],
) {
  const order = useRef<string[] | null>(null);
  if (!ready) return [];
  const key = (device: NodeDevice) => device.id.toLowerCase();
  order.current ??= rank(devices).map(key);
  const known = new Set(order.current);
  order.current.push(...devices.map(key).filter((id) => !known.has(id)));
  const position = new Map(order.current.map((id, index) => [id, index]));
  return [...devices].sort((a, b) => position.get(key(a))! - position.get(key(b))!);
}

/**
 * The devices linked to the account, one card each with a curve of its commands over the last
 * 24 hours.
 * The cards draw with the devices, and each curve follows once the counts arrive. The cards keep
 * the order they had when the page drew them: this computer, the connected devices, then the
 * rest, each by name. Each card links to the device's activity page through `navigation`.
 * Needs `@rome-os/node-ui/styles.css` in the host's Tailwind build.
 */
export function NodeDevices({
  url,
  devices,
  navigation,
  locale,
  thisDevice,
  manage,
  loading = false,
  loadingCount = 2,
  setup,
}: NodeDevicesProps) {
  const m = messagesFor(locale);
  const socket = useNodeSocket(url);
  const now = useNow(5000);
  const since = windowStart(now);
  const query = useMemo(() => ({ since, bucketMs: BUCKET_MS }), [since]);
  const { stats, supported, settled } = useStats(socket, query);
  // The cards wait only for the devices. The counts come over the socket, which can take
  // seconds to open on a slow network.
  const ready = !loading;
  const byPeer = useMemo(() => (stats ? statsByPeer(stats) : new Map()), [stats]);

  // Only the account's devices show, so a removed device leaves even with recent activity.
  const self = thisDevice?.id.toLowerCase();
  const listed = withThisDevice(devices, thisDevice);
  const showSetup = setup && ready && listed.length === 0;
  const statsOf = (device: NodeDevice): DeviceStats | undefined =>
    byPeer.get(device.id.toLowerCase());
  const selfOf = (device: NodeDevice) =>
    device.id.toLowerCase() === self ? thisDevice : undefined;
  const current = useFirstOrder(listed, ready, (list) => inDeviceOrder(list, thisDevice, locale));

  return (
    <Section
      aria-labelledby="node-devices-title"
      aria-busy={!(ready && settled) || undefined}
      className="@container gap-6"
    >
      <SectionHeader>
        <SectionHeading>
          {/* The host's tab already names the page, so the title is for screen readers. */}
          <SectionTitle id="node-devices-title" className="sr-only">
            {m.title}
          </SectionTitle>
          {/* Without devices, the setup content says what to do instead. */}
          {(!ready || listed.length > 0) && (
            <SectionDescription>{m.description}</SectionDescription>
          )}
          <ServiceProblem socket={socket} m={m} />
        </SectionHeading>
      </SectionHeader>

      {ready && !supported && (
        <p className="text-aux text-muted-foreground">{m.statsUnavailable}</p>
      )}

      {!ready && <DevicesSkeleton label={m.loading} action={Boolean(setup)} count={loadingCount} />}

      {ready && listed.length === 0 && setup?.empty}

      {current.length > 0 && (
        <ul aria-label={m.title} className="grid gap-2 @xl:grid-cols-2 @6xl:grid-cols-3">
          {current.map((device) => (
            <li key={device.id} className="grid">
              <DeviceCard
                device={device}
                self={selfOf(device)}
                navigation={navigation}
                manage={manage}
                m={m}
                locale={locale}
                chart={
                  settled ? supported && chartOf(statsOf(device), since, m, locale) : CHART_SLOT
                }
              />
            </li>
          ))}
        </ul>
      )}

      {/* Under the cards at the right, so linking another device comes after the ones already
          linked. It waits for the devices too, so the page draws once instead of jumping. */}
      {ready && !showSetup && setup && <div className="flex justify-end">{setup.action}</div>}
    </Section>
  );
}
