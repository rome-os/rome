import { useMutation } from "@tanstack/react-query";
import { emitSessionsChanged } from "@/lib/session-events";
import { Measure, Section } from "@rome-os/ui/page";
import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { lazy } from "@/lib/lazy-with-reload";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { ChevronDown, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { Spinner } from "@rome-os/ui/spinner";

import {
  AiToolBrandIcon,
  ModelProviderIcon,
  RomeCodexLockup,
  type AiToolBrandIconName,
} from "@/components/brand-icons/ai-tool-icons";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { SettingsGroup } from "@/components/settings-group";
import {
  DefaultProviderReadError,
  LabeledCheckbox,
  MakeDefaultProviderButton,
  OwnerPicksNote,
  useProviderName,
} from "@/components/default-provider";
import { Badge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/icon-button";
import { readRomeCredits, RomeCreditsRow } from "@/components/rome-credits-row";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { EmptyState, EmptyStateTitle } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSettings, useInvalidateSettings } from "@/hooks/use-settings";
import {
  type DefaultModelProvider,
  type DefaultProviderState,
  useDefaultProvider,
  useDismissDefaultProviderNote,
  useInvalidateDefaultProvider,
} from "@/hooks/use-default-provider";
import { FetchJsonError, type FetchJsonOptions, fetchJson } from "@/lib/fetch-json";
import {
  usePatchAiToolsStatus,
  useReadAiToolsStatus,
  useStartAiToolsStatusRefresh,
} from "@/hooks/use-ai-tools-status";
import { useSettingsPrerender } from "@/lib/settings-prerender";
import { Textarea } from "@/components/ui/textarea";
import { getApiErrorMessage } from "@/lib/api-error";
import {
  CUSTOM_ANTHROPIC_PROVIDER_ID,
  type AnthropicCompatibleConfigurationId,
  type AnthropicCompatibleProviderSummary,
} from "@rome/api-types/anthropic-compatible-providers";
import type { RomeCreditsView } from "@rome/api-types/rome-credits";

const TerminalModal = lazy(() => import("@/components/terminal-modal"));
const ChatGPTLoginModal = lazy(() =>
  import("@/components/chatgpt-login-modal").then((mod) => ({ default: mod.ChatGPTLoginModal })),
);
const CodexDeviceLoginModal = lazy(() =>
  import("@/components/codex-device-login-modal").then((mod) => ({
    default: mod.CodexDeviceLoginModal,
  })),
);

// ── Section: AI Tools ──────────────────────────────────

const AI_TOOL_ACTION_BUTTON_CLASS = "rounded-8 bg-surface-elevated hover:bg-surface-hover";
const AI_TOOLS_EDIT_TIMEOUT_MS = 30_000;

function fetchAiToolsWithDeadline<T>(
  url: string,
  options: Omit<FetchJsonOptions, "signal">,
  controller = new AbortController(),
) {
  const deadline = window.setTimeout(() => controller.abort(), AI_TOOLS_EDIT_TIMEOUT_MS);
  return fetchJson<T>(url, { ...options, signal: controller.signal }).finally(() =>
    window.clearTimeout(deadline),
  );
}

export interface AIToolStatus {
  loggedIn?: boolean;
  email?: string;
  authMethod?: string;
  authMode?: string;
  accountType?: string;
  usage?: AIToolUsageStatus;
  /**
   * Credentials are present but proven revoked server-side (Codex's refresh
   * token was revoked): `loggedIn` is false and the badge reads "needs
   * re-login" rather than a plain "not connected".
   */
  needsReauth?: boolean;
  /** The account is at its usage limit. */
  quotaExhausted?: boolean;
  /**
   * The limit is held, but the usage could not be read to confirm it: a
   * Retry or a new message in a chat checks whether it is over.
   */
  quotaUnconfirmed?: boolean;
}

interface UsageWindowStatus {
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
}

interface AIToolUsageStatus {
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string };
  checkedAt: string;
  source: string;
  fiveHour?: UsageWindowStatus;
  sevenDay?: UsageWindowStatus;
  error?: string;
}

type AIToolStatusMap = Record<string, AIToolStatus>;

export type { AnthropicCompatibleProviderSummary };

export interface AnthropicCompatibleConfiguredSummary {
  provider: AnthropicCompatibleConfigurationId;
  providerName: string;
  hasApiKey: boolean;
  updatedAt: string;
  needsReauth?: boolean;
  env?: Record<string, string>;
}

function readAnthropicProviderOptions(controller?: AbortController) {
  return fetchAiToolsWithDeadline<{
    providers?: AnthropicCompatibleProviderSummary[];
    configured?: AnthropicCompatibleConfiguredSummary | null;
  }>(
    "/api/ai-tools/anthropic-compatible-providers",
    {
      fallback: "Failed to load API providers",
    },
    controller,
  );
}

function withoutProviderEnv(configured: AnthropicCompatibleConfiguredSummary | null | undefined) {
  if (!configured) return null;
  const { env: _env, ...summary } = configured;
  return summary;
}

type AnthropicEnvEditorMode = "json" | "fields";

interface AnthropicEnvEntry {
  id: string;
  key: string;
  value: string;
}

let nextAnthropicEnvEntryId = 0;

function createAnthropicEnvEntry(key = "", value = ""): AnthropicEnvEntry {
  nextAnthropicEnvEntryId += 1;
  return { id: `anthropic-env-${nextAnthropicEnvEntryId}`, key, value };
}

function configuredCustomEnvEntries(
  configured: AnthropicCompatibleConfiguredSummary | null,
): AnthropicEnvEntry[] {
  if (configured?.provider !== CUSTOM_ANTHROPIC_PROVIDER_ID) return [];
  return Object.entries(configured.env ?? {}).map(([key, value]) =>
    createAnthropicEnvEntry(key, value),
  );
}

function serializeAnthropicEnvEntries(entries: AnthropicEnvEntry[]): string {
  const env = Object.fromEntries(entries.map((entry) => [entry.key, entry.value]));
  return JSON.stringify({ env }, null, 2);
}

function parseAnthropicEnvJson(
  text: string,
): { entries: AnthropicEnvEntry[]; error: null } | { entries: null; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { entries: null, error: "invalidJson" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: null, error: "envMustBeObject" };
  }
  const record = parsed as Record<string, unknown>;
  const candidate = "env" in record ? record.env : record;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { entries: null, error: "envMustBeObject" };
  }

  const entries: AnthropicEnvEntry[] = [];
  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (typeof value !== "string") {
      return { entries: null, error: "valuesMustBeStrings" };
    }
    entries.push(createAnthropicEnvEntry(key, value));
  }
  return { entries, error: null };
}

function buildCustomAnthropicEnvRequest(
  entries: AnthropicEnvEntry[],
):
  | { env: Record<string, string> }
  | { error: "emptyKey" | "emptyValue" | "duplicateKey" | "emptyEnv" } {
  if (entries.length === 0) return { error: "emptyEnv" };
  const env: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.key) return { error: "emptyKey" };
    if (entry.key in env) return { error: "duplicateKey" };
    if (!entry.value) return { error: "emptyValue" };
    env[entry.key] = entry.value;
  }
  return { env };
}

const AI_TOOL_PROVIDERS = [
  {
    id: "codex-login",
    i18nKey: "codex" as const,
    available: true,
    statusKey: "codex" as const,
    icon: "chatgpt" as const,
  },
  {
    id: "claude-login",
    i18nKey: "claudeCode" as const,
    available: true,
    statusKey: "claude" as const,
    icon: "claude" as const,
  },
  {
    id: "gemini-login",
    i18nKey: "geminiCli" as const,
    available: false,
    statusKey: "gemini" as const,
    icon: "gemini" as const,
  },
  {
    id: "grok-login",
    i18nKey: "grok" as const,
    available: false,
    statusKey: "grok" as const,
    icon: "grok" as const,
  },
] as const;

export type AiToolProviderId = (typeof AI_TOOL_PROVIDERS)[number]["statusKey"];

/** Whether any provider this panel would show is signed in. The connect step in
 *  chat probes `/api/ai-tools/status` and reads the answer through this, so it
 *  and the panel cannot disagree on what counts as connected. */
export function hasConnectedAiProvider(
  status: Partial<Record<string, { loggedIn?: boolean } | null>>,
  hiddenProviders: readonly AiToolProviderId[] = [],
): boolean {
  return AI_TOOL_PROVIDERS.filter((provider) => !hiddenProviders.includes(provider.statusKey)).some(
    (provider) => status[provider.statusKey]?.loggedIn === true,
  );
}

function ChatgptCreditsUsage({ usage }: { usage: AIToolUsageStatus | undefined }) {
  const { t, i18n } = useTranslation("settings");
  const settings = useSettings();
  if (settings.data?.["aiTools.codex.allowCredits"] !== true) return null;
  const credits = usage?.error ? undefined : usage?.credits;
  const value = credits?.unlimited
    ? t("aiTools.codexCredits.unlimited")
    : credits?.balance !== undefined
      ? t("aiTools.codexCredits.remaining", {
          balance: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 }).format(
            Number(credits.balance),
          ),
        })
      : credits?.hasCredits === false
        ? t("aiTools.codexCredits.empty")
        : t("aiTools.codexCredits.balanceUnavailable");
  return (
    <div
      role="group"
      aria-label={t("aiTools.codexCredits.balanceLabel")}
      className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1"
    >
      <span className="text-aux text-muted-foreground">
        {t("aiTools.codexCredits.balanceLabel")}
      </span>
      <span className="text-ui text-foreground tabular-nums">{value}</span>
    </div>
  );
}

function ChatgptSettingsDropdown() {
  const { t } = useTranslation("settings");
  const settings = useSettings();
  const invalidate = useInvalidateSettings();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      fetchJson("/api/settings", {
        method: "PUT",
        json: { "aiTools.codex.allowCredits": enabled },
        fallback: t("aiTools.codexCredits.saveFailed"),
      }),
    onSuccess: async () => {
      await invalidate();
      setConfirmOpen(false);
    },
  });
  function closeConfirmation() {
    if (save.isPending) return;
    setConfirmOpen(false);
    save.reset();
  }
  return (
    <>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className={AI_TOOL_ACTION_BUTTON_CLASS}>
            {t("aiTools.codexCredits.settingsButton")}
            <ChevronDown data-icon="inline-end" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-56 max-w-[calc(100vw-2rem)]"
          onCloseAutoFocus={(event) => {
            if (confirmOpen) event.preventDefault();
          }}
        >
          <DropdownMenuCheckboxItem
            checked={settings.data?.["aiTools.codex.allowCredits"] === true}
            disabled={!settings.isSuccess || save.isPending}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(enabled) => {
              save.reset();
              if (enabled) {
                setMenuOpen(false);
                setConfirmOpen(true);
              } else {
                save.mutate(false);
              }
            }}
          >
            {t("aiTools.codexCredits.label")}
          </DropdownMenuCheckboxItem>
          {(save.isError || settings.isError) && (
            <p role="alert" className="px-2 py-1 text-aux text-destructive">
              {t("aiTools.codexCredits.saveFailed")}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={confirmOpen} onClose={closeConfirmation} modal={save.isPending} size="sm">
        <DialogHeader onClose={closeConfirmation} closeLabel={t("common.cancel")}>
          <DialogTitle>{t("aiTools.codexCredits.confirmTitle")}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <DialogDescription>{t("aiTools.codexCredits.description")}</DialogDescription>
          <a
            href="https://chatgpt.com/settings/usage"
            target="_blank"
            rel="noopener noreferrer"
            className="text-ui text-primary-text underline underline-offset-4"
          >
            {t("aiTools.codexCredits.manageCredits")}
          </a>
          {save.isError && (
            <p role="alert" className="text-ui text-destructive">
              {t("aiTools.codexCredits.saveFailed")}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={closeConfirmation} disabled={save.isPending}>
            {t("common.cancel")}
          </Button>
          <Button onClick={() => save.mutate(true)} disabled={save.isPending}>
            {t("aiTools.codexCredits.enable")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

const LOGOUT_PROVIDER_CONFIG = {
  claude: {
    icon: undefined,
    titleKey: "aiTools.claudeLogout.title",
    descriptionKey: "aiTools.claudeLogout.description",
    failedKey: "aiTools.claudeLogout.failed",
  },
  codex: {
    icon: <RomeCodexLockup />,
    titleKey: "aiTools.codexLogout.title",
    descriptionKey: "aiTools.codexLogout.description",
    failedKey: "aiTools.codexLogout.failed",
  },
} as const;

type LogoutProvider = keyof typeof LOGOUT_PROVIDER_CONFIG;

/**
 * What logging out of `provider` does to the chats. A logout of the default
 * hands it to the other logged-in account, an expired one included, and with
 * none left to Rome credits when they can run. Either way the dialog asks
 * "Move existing chats too" while chats would move. Unchecked, they stay on
 * the logged-out provider and wait for a login. With neither, the chats pause.
 * docs/domains/agents.md#default-provider
 */
export function logoutOutcome(
  provider: LogoutProvider,
  state: DefaultProviderState | null | undefined,
  providerName: (provider: DefaultModelProvider) => string,
  t: TFunction<"settings">,
  choice: { moveExisting?: boolean; otherExpired?: boolean } = {},
): { text: string; asksToMove: boolean } | null {
  if (!state) return null;
  const leaving: DefaultModelProvider = provider === "claude" ? "anthropic" : "openai";
  const other: DefaultModelProvider = provider === "claude" ? "openai" : "anthropic";
  const moves = state.provider === leaving;
  if (state.signedIn[other] && !moves) return null;
  const asksToMove = moves && (state.followingChats ?? 0) > 0;
  const stay = asksToMove && choice.moveExisting === false;
  if (moves && state.signedIn[other]) {
    const name = providerName(other);
    const text = stay
      ? t("aiTools.logoutOutcome.otherBecomesDefaultStay", {
          provider: name,
          leaving: providerName(leaving),
        })
      : t("aiTools.logoutOutcome.otherBecomesDefault", { provider: name });
    return {
      text: choice.otherExpired
        ? `${text} ${t("aiTools.logoutOutcome.otherExpired", { provider: name })}`
        : text,
      asksToMove,
    };
  }
  if (moves && state.romeCreditsUsable) {
    return {
      text: stay
        ? t("aiTools.logoutOutcome.creditsBecomeDefaultStay", { leaving: providerName(leaving) })
        : t("aiTools.logoutOutcome.creditsBecomeDefault"),
      asksToMove,
    };
  }
  return { text: t("aiTools.logoutOutcome.pause"), asksToMove: false };
}

interface AiToolsPanelProps {
  hiddenProviders?: readonly AiToolProviderId[];
  showUsage?: boolean;
  /** Show the account's Rome credits above the sign-ins when it has any. */
  showRomeCredits?: boolean;
  /** Credits the caller already read. The panel then shows these and does not
   *  read or poll them itself. */
  romeCredits?: RomeCreditsView | null;
  /** Show the "AI Tools" heading with Refresh beside it, and the default
   *  provider note above the sign-ins. */
  showHeader?: boolean;
  onConnectedChange?: (connected: boolean) => void;
}

const AI_TOOLS_STATUS_REFRESH_MS = 30 * 60 * 1000;

function formatAccountType(value: string | undefined): string | null {
  if (!value) return null;
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatResetIn(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const diffMs = date.getTime() - Date.now();
  if (diffMs <= 0) return null;
  const totalMinutes = Math.floor(diffMs / 60_000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  if (days >= 1) {
    const h = totalHours % 24;
    return h > 0 ? `${days}d ${h}h` : `${days}d`;
  }
  if (totalHours >= 1) {
    const m = totalMinutes % 60;
    return m > 0 ? `${totalHours}h ${m}m` : `${totalHours}h`;
  }
  return `${Math.max(1, totalMinutes)}m`;
}

type UsageTone = "success" | "warning" | "destructive" | "muted";

const WINDOW_DURATION_MS: Record<"fiveHour" | "sevenDay", number> = {
  fiveHour: 5 * 60 * 60_000,
  sevenDay: 7 * 24 * 60 * 60_000,
};

function getTimeElapsedPercent(
  resetsAt: string | undefined,
  windowKey: "fiveHour" | "sevenDay",
): number | undefined {
  if (!resetsAt) return undefined;
  const resetMs = new Date(resetsAt).getTime();
  if (Number.isNaN(resetMs)) return undefined;
  const durationMs = WINDOW_DURATION_MS[windowKey];
  const remainingMs = resetMs - Date.now();
  if (remainingMs <= 0) return 100;
  if (remainingMs >= durationMs) return 0;
  return ((durationMs - remainingMs) / durationMs) * 100;
}

function getUsageTone(
  usagePercent: number | undefined,
  timePercent: number | undefined,
): UsageTone {
  if (usagePercent === undefined || !Number.isFinite(usagePercent)) return "muted";
  if (usagePercent < 10) return "success";
  if (timePercent === undefined || !Number.isFinite(timePercent) || timePercent <= 0) {
    return usagePercent > 98 ? "destructive" : "muted";
  }
  const ratio = usagePercent / timePercent;
  if (ratio < 0.85) return "success";
  if (ratio > 1.15 || usagePercent > 98 || usagePercent - timePercent > 10) {
    return "destructive";
  }
  return "warning";
}

const USAGE_TONE_CLASSES: Record<UsageTone, { bar: string; text: string }> = {
  success: { bar: "bg-success", text: "text-success-fg" },
  warning: { bar: "bg-warning", text: "text-warning-fg" },
  destructive: { bar: "bg-destructive", text: "text-destructive-fg" },
  muted: { bar: "bg-border-strong", text: "text-muted-foreground" },
};

/** The window as a tile: its share used, how far its time has run, and when it resets. */
function UsageWindowTile({
  label,
  window,
  windowKey,
}: {
  label: string;
  window: UsageWindowStatus | undefined;
  windowKey: "fiveHour" | "sevenDay";
}) {
  useMinuteTick();
  const usagePercent = window?.usedPercent;
  const timePercent = getTimeElapsedPercent(window?.resetsAt, windowKey);
  const tone = getUsageTone(usagePercent, timePercent);
  const classes = USAGE_TONE_CLASSES[tone];
  const hasUsage = usagePercent !== undefined && Number.isFinite(usagePercent);
  const usageWidth = hasUsage ? Math.min(100, Math.max(0, usagePercent)) : 0;
  const resetText = formatResetIn(window?.resetsAt);
  const hasMarker = timePercent !== undefined && Number.isFinite(timePercent);
  // The marker is the share of the window's time that has passed. The tone
  // compares the usage with it, so the marker is what explains the color.
  const markerLeft = hasMarker ? Math.min(98, Math.max(2, timePercent)) : null;

  return (
    <div className="min-w-0 rounded-8 border border-border bg-surface-muted/50 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="text-ui text-foreground">{label}</span>
          {resetText && (
            <span className="text-aux text-muted-foreground tabular-nums">
              <Trans
                i18nKey="settings:aiTools.usage.resetsIn"
                values={{ time: resetText }}
                components={{ 1: <span /> }}
              />
            </span>
          )}
        </div>
        <span
          className={`text-ui tabular-nums ${
            !hasUsage
              ? "text-muted-foreground"
              : tone === "warning" || tone === "destructive"
                ? classes.text
                : "text-foreground"
          }`}
        >
          {hasUsage ? `${Math.round(usagePercent)}%` : "—"}
        </span>
      </div>
      <div className="relative mt-2 h-1.5 rounded-full bg-border-subtle">
        <div
          className={`absolute inset-y-0 left-0 rounded-full ${classes.bar}`}
          style={{ width: `${usageWidth}%` }}
        />
        {markerLeft !== null && (
          <div
            className="absolute -top-0.5 -bottom-0.5 w-px bg-muted-foreground"
            style={{ left: `${markerLeft}%` }}
            aria-hidden
          />
        )}
      </div>
    </div>
  );
}

function AiToolIcon({ icon, muted = false }: { icon: AiToolBrandIconName; muted?: boolean }) {
  const color = muted
    ? "text-muted-foreground"
    : icon === "claude"
      ? "text-[#d97757]"
      : icon === "gemini"
        ? "text-[#4285f4]"
        : "text-foreground";
  return (
    <span
      className={`flex size-10 shrink-0 items-center justify-center rounded-8 bg-surface-muted ${color}`}
      aria-hidden
    >
      <AiToolBrandIcon icon={icon} className="size-5" />
    </span>
  );
}

function AnthropicCompatibleProviderLogo({ providerId }: { providerId: string }) {
  if (providerId === CUSTOM_ANTHROPIC_PROVIDER_ID) {
    return (
      <span aria-hidden>
        <AiToolBrandIcon icon="claude" className="size-4 shrink-0 text-[#d97757]" />
      </span>
    );
  }
  return (
    <ModelProviderIcon
      provider={providerId}
      fallback={false}
      className="size-4 shrink-0 object-contain"
    />
  );
}

/** "just now", "5 min. ago": how long since the usage was read. */
function checkedAgo(value: string | undefined, locale: string, t: TFunction<"settings">) {
  if (!value) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  const seconds = Math.min(0, Math.round((at - Date.now()) / 1_000));
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  const time =
    seconds > -60
      ? t("aiTools.status.justNow")
      : seconds > -3_600
        ? formatter.format(Math.ceil(seconds / 60), "minute")
        : seconds > -86_400
          ? formatter.format(Math.ceil(seconds / 3_600), "hour")
          : formatter.format(Math.ceil(seconds / 86_400), "day");
  return time;
}

/** Re-renders each minute, so "Last checked …" and "Resets in …" keep moving. */
function useMinuteTick() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((tick) => tick + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);
}

/** "Last checked 5 min. ago", beside Refresh. */
function LastChecked({ at }: { at: string | undefined }) {
  const { t, i18n } = useTranslation("settings");
  useMinuteTick();
  const time = checkedAgo(at, i18n.language, t);
  if (!time) return null;
  return (
    <span className="text-ui text-muted-foreground">{t("aiTools.lastChecked", { time })}</span>
  );
}

/** A provider card's status pill. */
function StatusPill({
  tone,
  children,
}: {
  tone: "success" | "warning" | "muted";
  children: ReactNode;
}) {
  return (
    <Badge variant={tone} className="whitespace-nowrap">
      {tone !== "muted" && (
        <span
          className={`size-1.5 rounded-full ${tone === "success" ? "bg-success" : "bg-warning"}`}
          aria-hidden
        />
      )}
      {children}
    </Badge>
  );
}

/**
 * The default-provider control on a signed-in provider's card: a badge on the
 * default, "Set as default" on the others. With one provider signed in it is
 * simply the default, so only the badge shows.
 */
export function DefaultProviderControl({
  provider,
  state,
  buttonVariant = "outline",
  buttonSize = "sm",
  buttonClassName = AI_TOOL_ACTION_BUTTON_CLASS,
}: {
  provider: DefaultModelProvider;
  state: DefaultProviderState | null | undefined;
  buttonVariant?: ComponentProps<typeof Button>["variant"];
  buttonSize?: ComponentProps<typeof Button>["size"];
  buttonClassName?: string;
}) {
  const { t } = useTranslation("settings");
  if (!state?.signedIn[provider]) return null;
  if (state.provider === provider) {
    return <Badge variant="info">{t("aiTools.defaultProvider.badge")}</Badge>;
  }
  // Rome credits run only while no AI account is logged in, so the choice is
  // between the two accounts.
  if (provider === "rome_credits") return null;
  if (!state.signedIn.anthropic || !state.signedIn.openai) return null;
  return (
    <MakeDefaultProviderButton
      provider={provider}
      variant={buttonVariant}
      size={buttonSize}
      className={buttonClassName}
    />
  );
}
/** "{to} is now the default, because {from} was removed." until the guardian dismisses it. */
function DefaultProviderNote({ state }: { state: DefaultProviderState | null | undefined }) {
  const { t } = useTranslation("settings");
  const providerName = useProviderName();
  const dismiss = useDismissDefaultProviderNote();
  const note = state?.note;
  if (!note) return null;
  return (
    <div
      role="note"
      className="flex items-center gap-2 rounded-8 border border-border bg-surface px-4 py-2"
    >
      <p className="min-w-0 flex-1 text-ui text-foreground">
        {t("aiTools.defaultProvider.removedNote", {
          to: providerName(note.to),
          from: providerName(note.from),
        })}
      </p>
      <IconButton
        size="sm"
        label={t("aiTools.defaultProvider.dismissNote")}
        icon={<X aria-hidden />}
        disabled={dismiss.isPending}
        onClick={() => dismiss.mutate()}
        className="text-muted-foreground hover:text-foreground"
      />
    </div>
  );
}

export function shouldShowAiToolUsage(
  showAiToolUsage: boolean,
  status: AIToolStatus | undefined,
  available: boolean,
): boolean {
  return showAiToolUsage && available && status?.loggedIn === true;
}

export function AiToolsPanel({
  hiddenProviders = [],
  showUsage = false,
  showRomeCredits = false,
  romeCredits: providedRomeCredits,
  showHeader = true,
  onConnectedChange,
}: AiToolsPanelProps) {
  const { t } = useTranslation("settings");
  const providerName = useProviderName();
  const uid = useId();
  const [terminalPreset, setTerminalPreset] = useState<string | null>(null);
  const [chatgptModalOpen, setChatgptModalOpen] = useState(false);
  const [deviceLoginModalOpen, setDeviceLoginModalOpen] = useState(false);
  const [anthropicProviderDialogOpen, setAnthropicProviderDialogOpen] = useState(false);
  const [logoutProvider, setLogoutProvider] = useState<LogoutProvider | null>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [checkingAnthropicProviderRemoval, setCheckingAnthropicProviderRemoval] = useState(false);
  const removalVerification = useRef<AbortController | null>(null);
  const [removeAnthropicProviderOpen, setRemoveAnthropicProviderOpen] = useState(false);
  const [removeAnthropicProviderError, setRemoveAnthropicProviderError] = useState<string | null>(
    null,
  );
  // The logout dialog's "Move existing chats too", checked each time a dialog opens.
  const [logoutMovesExisting, setLogoutMovesExisting] = useState(true);
  useEffect(() => {
    if (logoutProvider || removeAnthropicProviderOpen) setLogoutMovesExisting(true);
  }, [logoutProvider, removeAnthropicProviderOpen]);
  useEffect(
    () => () => {
      const pending = removalVerification.current;
      removalVerification.current = null;
      pending?.abort();
    },
    [],
  );
  const [toolStatus, setToolStatus] = useState<AIToolStatusMap>({});
  const [anthropicProviders, setAnthropicProviders] = useState<
    AnthropicCompatibleProviderSummary[]
  >([]);
  const [providerListStatus, setProviderListStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const providerListRequest = useRef(0);
  // A status response can omit the summary. An explicit null reports no saved key.
  const [configuredAnthropicProvider, setConfiguredAnthropicProvider] =
    useState<AnthropicCompatibleConfiguredSummary | null>();
  const [editableAnthropicProvider, setEditableAnthropicProvider] =
    useState<AnthropicCompatibleConfiguredSummary | null>(null);
  const [selectedAnthropicProvider, setSelectedAnthropicProvider] = useState("");
  const [anthropicApiKey, setAnthropicApiKey] = useState("");
  const [anthropicEnvEditorMode, setAnthropicEnvEditorMode] =
    useState<AnthropicEnvEditorMode>("json");
  const [anthropicEnvEntries, setAnthropicEnvEntries] = useState<AnthropicEnvEntry[]>([]);
  const [anthropicEnvJson, setAnthropicEnvJson] = useState(() => serializeAnthropicEnvEntries([]));
  const [anthropicEnvError, setAnthropicEnvError] = useState<string | null>(null);
  const [savingAnthropicProvider, setSavingAnthropicProvider] = useState(false);
  const [anthropicProviderMessage, setAnthropicProviderMessage] = useState("");
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusRefreshFailed, setStatusRefreshFailed] = useState(false);
  const prerendering = useSettingsPrerender();
  const refreshDefaultOnReveal = useRef(prerendering);
  const retryStatusOnReveal = useRef(
    prerendering || document.documentElement.dataset.romeSettingsPrerender === "open",
  );
  const retryCreditsOnReveal = useRef(prerendering);
  // The credits row waits for the first successful status only, since its
  // state depends on the ChatGPT login; a later re-read keeps it in place.
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [fetchedRomeCredits, setRomeCredits] = useState<RomeCreditsView | null>();
  const [creditsReadFinished, setCreditsReadFinished] = useState(false);
  const creditsRequest = useRef(0);
  const appliedCreditsRequest = useRef(0);
  const defaultDecision = useDefaultProvider({ refreshOnMount: true });
  const defaultProvider = defaultDecision.data;
  const waitingForDefault = !defaultDecision.isSuccess || defaultDecision.fetchStatus !== "idle";
  const invalidateDefaultProvider = useInvalidateDefaultProvider();
  const fetchesRomeCredits = showRomeCredits && providedRomeCredits === undefined;
  const romeCredits = providedRomeCredits === undefined ? fetchedRomeCredits : providedRomeCredits;

  // Rome Cloud owns the balance. A failed read keeps the last known one rather
  // than hiding the row during a transient outage.
  const fetchRomeCredits = useCallback(async () => {
    const request = ++creditsRequest.current;
    const credits = await readRomeCredits();
    if (credits !== undefined && request > appliedCreditsRequest.current) {
      appliedCreditsRequest.current = request;
      setRomeCredits(credits);
    }
    if (request === creditsRequest.current) setCreditsReadFinished(true);
  }, []);

  const readAiToolsStatus = useReadAiToolsStatus();
  const patchAiToolsStatus = usePatchAiToolsStatus();
  const startStatusRefresh = useStartAiToolsStatusRefresh();
  const statusRequest = useRef(0);

  // `shared` takes a read made a moment ago, such as the chat card's probe
  // just before it mounted this panel; every other read asks the instance.
  const fetchStatus = useCallback(
    async ({
      shared = false,
      reportFailure = false,
      refreshDefault = true,
    }: {
      shared?: boolean;
      reportFailure?: boolean;
      refreshDefault?: boolean;
    } = {}) => {
      const request = ++statusRequest.current;
      setLoadingStatus(true);
      try {
        const data = await readAiToolsStatus<{
          claude?: AIToolStatus;
          codex?: AIToolStatus;
          anthropicCompatible?: AnthropicCompatibleConfiguredSummary | null;
        }>({ fresh: !shared });
        if (request !== statusRequest.current) return;
        setToolStatus({
          ...(data.claude ? { claude: data.claude } : {}),
          ...(data.codex ? { codex: data.codex } : {}),
        });
        setStatusLoaded(true);
        setStatusRefreshFailed(false);
        // A sign-in or sign-out changes which providers can be the default.
        if (refreshDefault) void invalidateDefaultProvider();
        if (data.anthropicCompatible !== undefined) {
          setConfiguredAnthropicProvider(data.anthropicCompatible);
        }
      } catch {
        if (reportFailure && request === statusRequest.current) setStatusRefreshFailed(true);
      } finally {
        if (request === statusRequest.current) setLoadingStatus(false);
      }
    },
    [invalidateDefaultProvider, readAiToolsStatus],
  );

  function refreshAfterAccountChange() {
    window.dispatchEvent(new Event("rome:ai-tools-changed"));
    return readAiToolsStatus({ fresh: false }).catch(() => {});
  }

  useEffect(() => {
    fetchStatus({ shared: true }).catch(() => {
      /* ignore */
    });
    if (fetchesRomeCredits) {
      fetchRomeCredits().catch(() => {
        /* ignore */
      });
    }
  }, [fetchStatus, fetchRomeCredits, fetchesRomeCredits]);

  useEffect(() => {
    const refresh = () =>
      void fetchStatus({ shared: true, reportFailure: true, refreshDefault: false });
    window.addEventListener("rome:ai-tools-changed", refresh);
    window.addEventListener("rome:ai-tools-status-refreshed", refresh);
    return () => {
      window.removeEventListener("rome:ai-tools-changed", refresh);
      window.removeEventListener("rome:ai-tools-status-refreshed", refresh);
    };
  }, [fetchStatus]);

  useEffect(() => {
    if (prerendering || !refreshDefaultOnReveal.current) return;
    refreshDefaultOnReveal.current = false;
    void invalidateDefaultProvider({ cancelInFlight: true });
  }, [invalidateDefaultProvider, prerendering]);

  useEffect(() => {
    if (prerendering || loadingStatus || refreshPending || !retryStatusOnReveal.current) return;
    retryStatusOnReveal.current = false;
    const unread = [toolStatus.claude, toolStatus.codex].some(
      (status) => status !== undefined && status.loggedIn === undefined,
    );
    if (!statusLoaded || unread) void fetchStatus();
  }, [fetchStatus, loadingStatus, prerendering, refreshPending, statusLoaded, toolStatus]);

  useEffect(() => {
    if (
      prerendering ||
      !fetchesRomeCredits ||
      !creditsReadFinished ||
      !retryCreditsOnReveal.current
    )
      return;
    retryCreditsOnReveal.current = false;
    if (fetchedRomeCredits === undefined) void fetchRomeCredits();
  }, [creditsReadFinished, fetchesRomeCredits, fetchedRomeCredits, fetchRomeCredits, prerendering]);

  useEffect(() => {
    if (
      prerendering ||
      loadingStatus ||
      refreshPending ||
      anthropicProviderDialogOpen ||
      configuredAnthropicProvider !== undefined
    )
      return;
    let active = true;
    void readAnthropicProviderOptions()
      .then(({ configured }) => {
        if (active) {
          setConfiguredAnthropicProvider((current) =>
            current === undefined ? withoutProviderEnv(configured) : current,
          );
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    anthropicProviderDialogOpen,
    configuredAnthropicProvider,
    loadingStatus,
    prerendering,
    refreshPending,
  ]);

  useEffect(() => {
    if (refreshPending) return;
    const interval = window.setInterval(() => {
      void fetchStatus();
      if (fetchesRomeCredits) void fetchRomeCredits().catch(() => {});
    }, AI_TOOLS_STATUS_REFRESH_MS);
    return () => window.clearInterval(interval);
  }, [fetchStatus, fetchRomeCredits, fetchesRomeCredits, refreshPending]);

  function handleTerminalClose(authenticated: boolean) {
    setTerminalPreset(null);
    if (authenticated) void refreshAfterAccountChange();
    else void fetchStatus();
  }

  function resetCustomEnvEditor(configured: AnthropicCompatibleConfiguredSummary | null) {
    const entries = configuredCustomEnvEntries(configured);
    setAnthropicEnvEntries(entries);
    setAnthropicEnvJson(serializeAnthropicEnvEntries(entries));
    setAnthropicEnvEditorMode("json");
    setAnthropicEnvError(null);
  }

  async function fetchAnthropicProviders() {
    const request = ++providerListRequest.current;
    const summaryAtStart = configuredAnthropicProvider;
    setProviderListStatus("loading");
    try {
      const data = await readAnthropicProviderOptions();
      if (request !== providerListRequest.current) return;
      const configured = data.configured ?? null;
      const providers = Array.isArray(data.providers) ? data.providers : [];
      setAnthropicProviders(providers);
      setEditableAnthropicProvider(configured);
      const summary = withoutProviderEnv(configured);
      setConfiguredAnthropicProvider((current) => {
        if (current === summaryAtStart) return summary;
        if (current?.updatedAt && summary?.updatedAt && summary.updatedAt > current.updatedAt) {
          return summary;
        }
        return current;
      });
      setSelectedAnthropicProvider(configured?.provider ?? providers[0]?.id ?? "");
      resetCustomEnvEditor(configured);
      setProviderListStatus("ready");
      if (
        summaryAtStart === undefined ||
        summary?.provider !== summaryAtStart?.provider ||
        summary?.updatedAt !== summaryAtStart?.updatedAt
      ) {
        void refreshAfterAccountChange();
      }
    } catch {
      if (request === providerListRequest.current) setProviderListStatus("failed");
    }
  }

  function openAnthropicProviderDialog() {
    setAnthropicProviderMessage("");
    setSelectedAnthropicProvider("");
    setAnthropicProviderDialogOpen(true);
    void fetchAnthropicProviders();
  }

  function closeAnthropicProviderDialog() {
    providerListRequest.current++;
    setAnthropicProviderDialogOpen(false);
    setEditableAnthropicProvider(null);
    setAnthropicApiKey("");
    setAnthropicProviderMessage("");
    resetCustomEnvEditor(null);
  }

  function handleAnthropicProviderChange(provider: string) {
    setSelectedAnthropicProvider(provider);
    setAnthropicProviderMessage("");
    if (provider === CUSTOM_ANTHROPIC_PROVIDER_ID) {
      resetCustomEnvEditor(editableAnthropicProvider);
    }
  }

  function handleAnthropicEnvJsonChange(value: string) {
    setAnthropicEnvJson(value);
    const parsed = parseAnthropicEnvJson(value);
    if (!parsed.entries) {
      setAnthropicEnvError(parsed.error);
      return;
    }
    setAnthropicEnvEntries(parsed.entries);
    setAnthropicEnvError(null);
  }

  function handleAnthropicEnvEditorModeChange(mode: string) {
    if (mode !== "json" && mode !== "fields") return;
    if (mode === "fields") {
      const parsed = parseAnthropicEnvJson(anthropicEnvJson);
      if (!parsed.entries) {
        setAnthropicEnvError(parsed.error);
        return;
      }
      setAnthropicEnvEntries(parsed.entries);
      setAnthropicEnvError(null);
    } else {
      const keys = anthropicEnvEntries.map((entry) => entry.key);
      if (new Set(keys).size !== keys.length) {
        setAnthropicEnvError("duplicateKey");
        return;
      }
      setAnthropicEnvJson(serializeAnthropicEnvEntries(anthropicEnvEntries));
      setAnthropicEnvError(null);
    }
    setAnthropicEnvEditorMode(mode);
  }

  function updateAnthropicEnvEntry(id: string, field: "key" | "value", value: string) {
    setAnthropicEnvEntries((entries) =>
      entries.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              [field]: value,
            }
          : entry,
      ),
    );
    setAnthropicEnvError(null);
  }

  async function handleRefresh() {
    const request = statusRequest.current;
    const isCurrentRefresh = startStatusRefresh();
    const isCurrent = () => request === statusRequest.current && isCurrentRefresh();
    const fallback = t("aiTools.refreshFailed");
    setRefreshPending(true);
    setRefreshError(null);
    if (fetchesRomeCredits) void fetchRomeCredits().catch(() => {});
    try {
      const data = await fetchAiToolsWithDeadline<{
        claude: AIToolStatus & {
          anthropicCompatible?: AnthropicCompatibleConfiguredSummary | null;
        };
        codex: AIToolStatus;
      }>("/api/ai-tools/refresh", { method: "POST", fallback });
      if (!isCurrent()) return;
      // Core can return just quotaExhausted for a provider with no account report.
      const hasToolStates = [data?.claude, data?.codex].every(
        (status) =>
          typeof status?.loggedIn === "boolean" ||
          (status?.loggedIn === undefined && typeof status?.quotaExhausted === "boolean"),
      );
      if (!hasToolStates) throw new Error(fallback);
      const anthropicCompatible = data.claude?.anthropicCompatible;
      // /refresh nests the summary, while shared status readers expect it at the top level.
      patchAiToolsStatus({
        claude: data.claude,
        codex: data.codex,
        ...(anthropicCompatible === undefined ? {} : { anthropicCompatible }),
      });
      void invalidateDefaultProvider({ cancelInFlight: true });
    } catch (error) {
      if (isCurrent()) setRefreshError(error instanceof FetchJsonError ? error.message : fallback);
    } finally {
      setRefreshPending(false);
    }
  }

  async function handleLogout() {
    if (!logoutProvider) return;
    const provider = logoutProvider;
    const config = LOGOUT_PROVIDER_CONFIG[provider];
    const fallbackError = t(config.failedKey);
    setLogoutPending(true);
    setLogoutError(null);
    try {
      const res = await fetch(`/api/ai-tools/${provider}/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ moveExisting: logoutMovesExisting }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setLogoutError(data.error || fallbackError);
        return;
      }
      setLogoutProvider(null);
      // A logout of the default may pin the open chats: they read themselves again.
      emitSessionsChanged();
      await refreshAfterAccountChange();
    } catch {
      setLogoutError(fallbackError);
    } finally {
      setLogoutPending(false);
    }
  }

  async function saveAnthropicProviderCredentials() {
    setSavingAnthropicProvider(true);
    setAnthropicProviderMessage("");
    try {
      let requestBody: Record<string, unknown>;
      if (selectedAnthropicProvider === CUSTOM_ANTHROPIC_PROVIDER_ID) {
        let entries = anthropicEnvEntries;
        if (anthropicEnvEditorMode === "json") {
          const parsed = parseAnthropicEnvJson(anthropicEnvJson);
          if (!parsed.entries) {
            setAnthropicEnvError(parsed.error);
            return;
          }
          entries = parsed.entries;
          setAnthropicEnvEntries(entries);
        }
        const custom = buildCustomAnthropicEnvRequest(entries);
        if ("error" in custom) {
          setAnthropicEnvError(custom.error);
          return;
        }
        requestBody = {
          provider: CUSTOM_ANTHROPIC_PROVIDER_ID,
          env: custom.env,
        };
      } else {
        requestBody = {
          provider: selectedAnthropicProvider,
          apiKey: anthropicApiKey,
        };
      }
      const res = await fetch("/api/ai-tools/anthropic-compatible-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      if (!res.ok) {
        throw new Error(
          await getApiErrorMessage(res, t("aiTools.otherProviders.saveFailedFallback")),
        );
      }
      const data = (await res.json()) as {
        configured?: AnthropicCompatibleConfiguredSummary | null;
      };
      setConfiguredAnthropicProvider(withoutProviderEnv(data.configured));
      setAnthropicApiKey("");
      await refreshAfterAccountChange();
      closeAnthropicProviderDialog();
    } catch (error) {
      setAnthropicProviderMessage(
        error instanceof Error ? error.message : t("aiTools.otherProviders.saveFailedFallback"),
      );
    } finally {
      setSavingAnthropicProvider(false);
    }
  }

  async function verifyAnthropicProviderRemoval() {
    const request = statusRequest.current;
    const controller = new AbortController();
    removalVerification.current?.abort();
    removalVerification.current = controller;
    const isCurrent = () =>
      removalVerification.current === controller && request === statusRequest.current;
    setCheckingAnthropicProviderRemoval(true);
    setRemoveAnthropicProviderError(null);
    try {
      const status = await fetchAiToolsWithDeadline<{
        anthropicCompatible?: AnthropicCompatibleConfiguredSummary | null;
      }>("/api/ai-tools/status", { fallback: t("aiTools.refreshFailed") }, controller);
      if (!isCurrent()) return;
      const summary =
        status.anthropicCompatible === undefined
          ? withoutProviderEnv((await readAnthropicProviderOptions(controller)).configured)
          : status.anthropicCompatible;
      if (!isCurrent()) return;
      setConfiguredAnthropicProvider(summary);
      patchAiToolsStatus({ ...status, anthropicCompatible: summary });
      setRemoveAnthropicProviderOpen(summary !== null);
    } catch {
      if (isCurrent()) setStatusRefreshFailed(true);
    } finally {
      if (removalVerification.current === controller) {
        removalVerification.current = null;
        setCheckingAnthropicProviderRemoval(false);
      }
    }
  }

  async function clearAnthropicProviderCredentials() {
    setSavingAnthropicProvider(true);
    setRemoveAnthropicProviderError(null);
    try {
      const res = await fetch("/api/ai-tools/anthropic-compatible-credentials", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ moveExisting: logoutMovesExisting }),
      });
      if (!res.ok) {
        throw new Error(
          await getApiErrorMessage(res, t("aiTools.otherProviders.removeFailedFallback")),
        );
      }
      setConfiguredAnthropicProvider(null);
      setRemoveAnthropicProviderOpen(false);
      emitSessionsChanged();
      await refreshAfterAccountChange();
    } catch (error) {
      setRemoveAnthropicProviderError(
        error instanceof Error ? error.message : t("aiTools.otherProviders.removeFailedFallback"),
      );
    } finally {
      setSavingAnthropicProvider(false);
    }
  }

  const selectedProvider = anthropicProviders.find(
    (provider) => provider.id === selectedAnthropicProvider,
  );
  const visibleProviders = AI_TOOL_PROVIDERS.filter(
    (provider) => provider.available && !hiddenProviders.includes(provider.statusKey),
  );
  const anyConnected = hasConnectedAiProvider(toolStatus, hiddenProviders);
  const logoutConfig = logoutProvider ? LOGOUT_PROVIDER_CONFIG[logoutProvider] : null;
  // Rome credits show only while no AI account is logged in. Rome counts an
  // unknown login as logged in, so only an explicit false on both counts.
  const noAccountLoggedIn =
    toolStatus.claude?.loggedIn === false &&
    toolStatus.codex?.loggedIn === false &&
    defaultProvider?.signedIn.anthropic !== true &&
    defaultProvider?.signedIn.openai !== true;
  // Whether the other account's login expired: it still takes the default.
  const otherExpired = (leaving: LogoutProvider) =>
    (leaving === "claude" ? toolStatus.codex : toolStatus.claude)?.needsReauth === true;
  const outcomeOf = (leaving: LogoutProvider) =>
    logoutOutcome(leaving, defaultProvider, providerName, t, {
      moveExisting: logoutMovesExisting,
      otherExpired: otherExpired(leaving),
    });
  const logoutOutcomeNow = logoutProvider ? outcomeOf(logoutProvider) : null;
  const removeOutcome = outcomeOf("claude");
  const logoutDescription = logoutConfig
    ? [t(logoutConfig.descriptionKey), logoutOutcomeNow?.text].filter(Boolean).join(" ")
    : "";
  const moveCheckbox = (outcome: ReturnType<typeof logoutOutcome>, disabled: boolean) =>
    outcome?.asksToMove ? (
      <>
        <LabeledCheckbox
          checked={logoutMovesExisting}
          disabled={disabled}
          onCheckedChange={setLogoutMovesExisting}
        >
          {t("aiTools.defaultProvider.moveExisting")}
        </LabeledCheckbox>
        <OwnerPicksNote />
      </>
    ) : null;

  useEffect(() => {
    if (!loadingStatus) onConnectedChange?.(anyConnected);
  }, [anyConnected, loadingStatus, onConnectedChange]);

  const PanelMeasure = showHeader ? Measure : Fragment;
  const PanelSection = showHeader ? Section : Fragment;

  // The default first, the rest in their listed order.
  // As the Default badge decides it: a default whose sign-in expired keeps its place.
  const defaultStatusKey =
    defaultProvider?.provider === "anthropic"
      ? "claude"
      : defaultProvider?.provider === "openai"
        ? "codex"
        : null;
  const sortsFirst = (statusKey: AiToolProviderId) =>
    statusKey === defaultStatusKey && toolStatus[statusKey]?.loggedIn === true;
  const orderedProviders = [...visibleProviders].sort(
    (a, b) => Number(sortsFirst(b.statusKey)) - Number(sortsFirst(a.statusKey)),
  );
  // The latest usage read across the signed-in accounts, for "Last checked".
  const lastCheckedAt = orderedProviders
    .map((provider) => toolStatus[provider.statusKey])
    .filter((status) => status?.loggedIn === true)
    .map((status) => status?.usage?.checkedAt)
    .filter((at): at is string => at !== undefined && !Number.isNaN(Date.parse(at)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];

  const panel = (
    <PanelMeasure>
      <PanelSection>
        {showHeader && <DefaultProviderNote state={defaultProvider} />}
        <div className="flex flex-col gap-3">
          {statusRefreshFailed && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-ui text-destructive">
                {t("aiTools.refreshFailed")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingStatus || refreshPending}
                onClick={() => void fetchStatus({ reportFailure: true })}
              >
                {t("page.retry")}
              </Button>
            </div>
          )}
          {showRomeCredits && romeCredits && statusLoaded && noAccountLoggedIn && (
            <div className="overflow-hidden rounded-12 border border-border bg-surface py-2">
              <RomeCreditsRow
                credits={romeCredits}
                defaultControl={
                  <DefaultProviderControl provider="rome_credits" state={defaultProvider} />
                }
              />
            </div>
          )}
          {orderedProviders.map((provider) => {
            const status = toolStatus[provider.statusKey];
            const isLoggedIn = status?.loggedIn === true;
            // Revoked credentials read as a distinct "needs re-login" badge (and
            // still offer the sign-in buttons, since loggedIn is false).
            const needsReauth = status?.needsReauth === true;
            const providerName = t(`aiTools.providers.${provider.i18nKey}.name` as const);
            const defaultKey: DefaultModelProvider =
              provider.statusKey === "claude" ? "anthropic" : "openai";
            const isDefault =
              defaultProvider?.provider === defaultKey &&
              defaultProvider.signedIn[defaultKey] === true;
            const usesManagedApiKey =
              provider.id === "claude-login" &&
              (status?.authMethod === "stored-compatible" ||
                configuredAnthropicProvider?.hasApiKey === true);
            const usesEnvironmentApiKey =
              provider.id === "claude-login" && status?.authMethod === "environment";
            const usesApiKey = usesManagedApiKey || usesEnvironmentApiKey;
            const accountType = formatAccountType(status?.accountType);
            const apiKeyProviderName =
              configuredAnthropicProvider?.provider === CUSTOM_ANTHROPIC_PROVIDER_ID
                ? t("aiTools.otherProviders.custom.providerName")
                : (configuredAnthropicProvider?.providerName ?? accountType ?? providerName);
            const shouldShowUsage =
              !usesApiKey && shouldShowAiToolUsage(showUsage, status, provider.available);
            const connected = isLoggedIn || usesApiKey;
            // A connected account at its usage limit says so, and whether the
            // limit could be confirmed, instead of reading as merely connected.
            const quotaHeld = isLoggedIn && !usesApiKey && status?.quotaExhausted === true;
            const quotaUnconfirmed = quotaHeld && status?.quotaUnconfirmed === true;
            const statusPill = loadingStatus ? null : quotaHeld ? (
              <StatusPill tone="warning">
                {quotaUnconfirmed
                  ? t("aiTools.status.quotaUnknown")
                  : t("aiTools.status.quotaUsedUp")}
              </StatusPill>
            ) : isLoggedIn ? (
              <StatusPill tone="success">
                {usesApiKey ? t("aiTools.status.apiKeyActive") : t("aiTools.status.connected")}
              </StatusPill>
            ) : needsReauth ? (
              <StatusPill tone="warning">
                {usesApiKey
                  ? t("aiTools.status.apiKeyNeedsUpdate")
                  : t("aiTools.status.needsReauth")}
              </StatusPill>
            ) : (
              <StatusPill tone="muted">{t("aiTools.status.notConnected")}</StatusPill>
            );

            // The line under the name.
            let subtitle: ReactNode = null;
            if (usesManagedApiKey && configuredAnthropicProvider) {
              subtitle = (
                <span className="flex items-center gap-2">
                  <AnthropicCompatibleProviderLogo
                    providerId={configuredAnthropicProvider.provider}
                  />
                  <span>{apiKeyProviderName}</span>
                </span>
              );
            } else if (usesEnvironmentApiKey) {
              subtitle = t("aiTools.authSource.environmentApiKey");
            } else if (isLoggedIn) {
              // As before, a phone shows the method alone.
              subtitle = status.authMethod ? (
                <>
                  <span className="hidden sm:inline">
                    <Trans
                      i18nKey="aiTools.status.signedInWith"
                      t={t}
                      values={{ method: status.authMethod }}
                      components={{ 1: <span /> }}
                    />
                  </span>
                  <span className="sm:hidden">{status.authMethod}</span>
                </>
              ) : (
                t("aiTools.status.signedIn")
              );
            }

            const destructiveGhost =
              "text-destructive hover:bg-destructive/10 hover:text-destructive";
            const logoutPendingHere = logoutProvider === provider.statusKey && logoutPending;

            // The controls beside the status pill.
            let headerActions: ReactNode;
            if (usesManagedApiKey && configuredAnthropicProvider) {
              headerActions = (
                <>
                  <Button
                    variant="outline"
                    className={AI_TOOL_ACTION_BUTTON_CLASS}
                    disabled={refreshPending || checkingAnthropicProviderRemoval}
                    onClick={openAnthropicProviderDialog}
                  >
                    {t("aiTools.otherProviders.changeProvider")}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => void verifyAnthropicProviderRemoval()}
                    disabled={
                      savingAnthropicProvider || refreshPending || checkingAnthropicProviderRemoval
                    }
                    className={destructiveGhost}
                  >
                    {t("common.remove")}
                  </Button>
                </>
              );
            } else if (connected) {
              headerActions = (
                <>
                  {provider.id === "claude-login" && (
                    <Button
                      variant="outline"
                      className={AI_TOOL_ACTION_BUTTON_CLASS}
                      title={t("aiTools.otherProviders.apiProvidersTooltip")}
                      disabled={refreshPending}
                      onClick={openAnthropicProviderDialog}
                    >
                      {t("aiTools.otherProviders.apiKey")}
                    </Button>
                  )}
                  {provider.statusKey === "codex" && status?.authMode === "chatgpt" && (
                    <ChatgptSettingsDropdown />
                  )}
                  {!usesApiKey && (
                    <Button
                      variant="ghost"
                      disabled={logoutPendingHere}
                      aria-label={logoutPendingHere ? t("aiTools.loggingOut") : undefined}
                      onClick={() => {
                        setLogoutError(null);
                        setLogoutProvider(provider.id === "codex-login" ? "codex" : "claude");
                      }}
                      className={destructiveGhost}
                    >
                      {logoutPendingHere ? (
                        <>
                          <Spinner
                            data-icon="inline-start"
                            size="sm"
                            label={t("aiTools.loggingOut")}
                          />
                          <span aria-hidden>{t("aiTools.loggingOut")}</span>
                        </>
                      ) : (
                        t("aiTools.logOut")
                      )}
                    </Button>
                  )}
                </>
              );
            } else {
              // The two ways to sign in, side by side at equal weight.
              headerActions =
                provider.id === "codex-login" ? (
                  <ButtonGroup>
                    <Button
                      type="button"
                      variant="outline"
                      className={AI_TOOL_ACTION_BUTTON_CLASS}
                      onClick={() => setChatgptModalOpen(true)}
                    >
                      {t("aiTools.methods.browser")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className={AI_TOOL_ACTION_BUTTON_CLASS}
                      onClick={() => setDeviceLoginModalOpen(true)}
                    >
                      {t("aiTools.methods.deviceCode")}
                    </Button>
                  </ButtonGroup>
                ) : (
                  <ButtonGroup>
                    <Button
                      type="button"
                      variant="outline"
                      className={AI_TOOL_ACTION_BUTTON_CLASS}
                      onClick={() => setTerminalPreset(provider.id)}
                    >
                      {t("aiTools.logIn")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className={AI_TOOL_ACTION_BUTTON_CLASS}
                      title={t("aiTools.otherProviders.apiProvidersTooltip")}
                      disabled={refreshPending}
                      onClick={openAnthropicProviderDialog}
                    >
                      {t("aiTools.otherProviders.apiKey")}
                    </Button>
                  </ButtonGroup>
                );
            }

            return (
              <div
                key={provider.id}
                data-ai-tool-card={provider.statusKey}
                className={`overflow-hidden rounded-12 border bg-surface ${
                  connected || needsReauth ? "border-border" : "border-dashed border-border-strong"
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
                  <div className="flex min-w-0 grow basis-60 items-center gap-3">
                    <AiToolIcon icon={provider.icon} muted={!connected && !needsReauth} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <h3 className="text-section text-foreground">{providerName}</h3>
                        {isLoggedIn && isDefault && (
                          <DefaultProviderControl provider={defaultKey} state={defaultProvider} />
                        )}
                        {isLoggedIn && status.authMethod && accountType && !usesApiKey && (
                          <Badge variant="muted">{accountType}</Badge>
                        )}
                        {isLoggedIn && !isDefault && (
                          <DefaultProviderControl
                            provider={defaultKey}
                            state={defaultProvider}
                            buttonVariant="ghost"
                            buttonSize="xs"
                            buttonClassName="text-muted-foreground"
                          />
                        )}
                        {!connected && !needsReauth && statusPill}
                      </div>
                      {subtitle ? (
                        <p className="mt-1 text-ui text-muted-foreground">{subtitle}</p>
                      ) : null}
                    </div>
                  </div>
                  <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
                    {(connected || needsReauth) && statusPill}
                    {headerActions}
                  </div>
                </div>

                {quotaUnconfirmed && (
                  <p className="border-t border-border p-4 text-ui text-muted-foreground">
                    {t("aiTools.quotaUnknownNote", { provider: providerName })}
                  </p>
                )}
                {shouldShowUsage && (
                  <div className="border-t border-border p-4">
                    {status.usage?.error ? (
                      <p role="alert" className="mb-3 text-ui text-destructive">
                        {t("aiTools.usage.unavailable")}
                      </p>
                    ) : null}
                    {provider.statusKey === "codex" && status.authMode === "chatgpt" && (
                      <ChatgptCreditsUsage usage={status.usage} />
                    )}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <UsageWindowTile
                        label={t("aiTools.usage.fiveHour")}
                        window={status.usage?.error ? undefined : status.usage?.fiveHour}
                        windowKey="fiveHour"
                      />
                      <UsageWindowTile
                        label={t("aiTools.usage.sevenDay")}
                        window={status.usage?.error ? undefined : status.usage?.sevenDay}
                        windowKey="sevenDay"
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <Dialog
          open={anthropicProviderDialogOpen}
          onClose={closeAnthropicProviderDialog}
          ariaLabel={t("aiTools.otherProviders.title")}
          size="lg"
        >
          <DialogHeader onClose={closeAnthropicProviderDialog} closeLabel={t("common.cancel")}>
            <div className="flex items-center gap-2">
              <DialogTitle>{t("aiTools.otherProviders.title")}</DialogTitle>
              <span className="text-aux text-warning-fg">
                {t("aiTools.otherProviders.experimental")}
              </span>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <DialogDescription>{t("aiTools.otherProviders.dialogDescription")}</DialogDescription>
            {providerListStatus === "failed" && (
              <div className="space-y-2">
                <p role="alert" className="text-ui text-destructive">
                  {t("page.loadFailedFallback")}
                </p>
                <Button type="button" size="sm" onClick={() => void fetchAnthropicProviders()}>
                  {t("page.retry")}
                </Button>
              </div>
            )}
            <div
              className={
                selectedProvider?.kind === "custom"
                  ? "max-w-xs"
                  : "grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]"
              }
            >
              <Field>
                <FieldLabel htmlFor={`${uid}-anthropic-provider`}>
                  {t("aiTools.otherProviders.providerLabel")}
                </FieldLabel>
                <Select
                  value={selectedAnthropicProvider}
                  onValueChange={handleAnthropicProviderChange}
                  disabled={providerListStatus !== "ready"}
                >
                  <SelectTrigger id={`${uid}-anthropic-provider`} className="w-full">
                    <SelectValue placeholder={t("aiTools.otherProviders.providerPlaceholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    {anthropicProviders.map((provider) => (
                      <SelectItem key={provider.id} value={provider.id}>
                        <span className="flex items-center gap-2">
                          <AnthropicCompatibleProviderLogo providerId={provider.id} />
                          <span>
                            {provider.id === CUSTOM_ANTHROPIC_PROVIDER_ID
                              ? t("aiTools.otherProviders.custom.providerName")
                              : provider.name}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {selectedProvider?.kind !== "custom" && (
                <Field>
                  <FieldLabel htmlFor={`${uid}-anthropic-api-key`}>
                    {t("aiTools.otherProviders.apiKeyLabel")}
                  </FieldLabel>
                  <Input
                    id={`${uid}-anthropic-api-key`}
                    type="password"
                    value={anthropicApiKey}
                    onChange={(event) => setAnthropicApiKey(event.target.value)}
                    placeholder={
                      editableAnthropicProvider?.hasApiKey
                        ? t("aiTools.otherProviders.apiKeyPlaceholderReplace")
                        : t("aiTools.otherProviders.apiKeyPlaceholderNew")
                    }
                    className="w-full"
                  />
                </Field>
              )}
            </div>
            {selectedProvider?.kind === "preset" &&
              selectedProvider.apiKeyEnvVar &&
              selectedProvider.baseUrl && (
                <p className="text-aux text-muted-foreground">
                  {t("aiTools.otherProviders.envHint", {
                    envVar: selectedProvider.apiKeyEnvVar,
                    baseUrl: selectedProvider.baseUrl,
                  })}
                </p>
              )}
            {selectedProvider?.kind === "custom" && (
              <div className="space-y-3 rounded-12 border border-border bg-muted/20 p-3">
                <p className="text-ui text-foreground">
                  {t("aiTools.otherProviders.custom.title")}
                </p>
                <SegmentedControl
                  aria-label={t("aiTools.otherProviders.custom.inputModeLabel")}
                  size="sm"
                  value={anthropicEnvEditorMode}
                  onValueChange={handleAnthropicEnvEditorModeChange}
                  options={[
                    { value: "json", label: t("aiTools.otherProviders.custom.jsonMode") },
                    { value: "fields", label: t("aiTools.otherProviders.custom.fieldsMode") },
                  ]}
                />
                {anthropicEnvEditorMode === "json" ? (
                  <Textarea
                    aria-label={t("aiTools.otherProviders.custom.jsonLabel")}
                    value={anthropicEnvJson}
                    onChange={(event) => handleAnthropicEnvJsonChange(event.target.value)}
                    placeholder={t("aiTools.otherProviders.custom.jsonPlaceholder")}
                    spellCheck={false}
                    className="min-h-64 resize-y font-mono text-aux"
                    aria-invalid={anthropicEnvError ? true : undefined}
                  />
                ) : (
                  <div className="space-y-2">
                    {anthropicEnvEntries.length === 0 ? (
                      <EmptyState className="rounded-8 border border-dashed border-border">
                        <EmptyStateTitle>
                          {t("aiTools.otherProviders.custom.emptyFields")}
                        </EmptyStateTitle>
                      </EmptyState>
                    ) : (
                      anthropicEnvEntries.map((entry, index) => (
                        <div
                          key={entry.id}
                          className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_auto]"
                        >
                          <Input
                            aria-label={t("aiTools.otherProviders.custom.keyAriaLabel", {
                              index: index + 1,
                            })}
                            value={entry.key}
                            onChange={(event) =>
                              updateAnthropicEnvEntry(entry.id, "key", event.target.value)
                            }
                            placeholder={t("aiTools.otherProviders.custom.keyPlaceholder")}
                            className="font-mono text-aux max-sm:col-span-2"
                          />
                          <Input
                            aria-label={t("aiTools.otherProviders.custom.valueAriaLabel", {
                              index: index + 1,
                            })}
                            type="text"
                            value={entry.value}
                            onChange={(event) =>
                              updateAnthropicEnvEntry(entry.id, "value", event.target.value)
                            }
                            placeholder={t("aiTools.otherProviders.custom.valuePlaceholder")}
                            className="font-mono text-aux"
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-md"
                            className="text-muted-foreground hover:text-destructive"
                            aria-label={t("aiTools.otherProviders.custom.removeVariable", {
                              key: entry.key || index + 1,
                            })}
                            onClick={() => {
                              setAnthropicEnvEntries((entries) =>
                                entries.filter((candidate) => candidate.id !== entry.id),
                              );
                              setAnthropicEnvError(null);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      ))
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setAnthropicEnvEntries((entries) => [
                          ...entries,
                          createAnthropicEnvEntry(),
                        ]);
                        setAnthropicEnvError(null);
                      }}
                    >
                      <Plus data-icon="inline-start" />
                      {t("aiTools.otherProviders.custom.addVariable")}
                    </Button>
                  </div>
                )}
                {anthropicEnvError && (
                  <p role="alert" className="text-aux text-destructive">
                    {t(
                      `aiTools.otherProviders.custom.errors.${anthropicEnvError}` as
                        | "aiTools.otherProviders.custom.errors.invalidJson"
                        | "aiTools.otherProviders.custom.errors.envMustBeObject"
                        | "aiTools.otherProviders.custom.errors.valuesMustBeStrings"
                        | "aiTools.otherProviders.custom.errors.emptyKey"
                        | "aiTools.otherProviders.custom.errors.emptyValue"
                        | "aiTools.otherProviders.custom.errors.duplicateKey"
                        | "aiTools.otherProviders.custom.errors.emptyEnv",
                    )}
                  </p>
                )}
                <p className="text-aux text-muted-foreground">
                  {t("aiTools.otherProviders.custom.securityHint")}
                </p>
              </div>
            )}
            {editableAnthropicProvider?.needsReauth && (
              <p className="text-ui text-warning-fg">
                {t("aiTools.otherProviders.needsApiKeyUpdate", {
                  providerName: editableAnthropicProvider.providerName,
                })}
              </p>
            )}
            {anthropicProviderMessage && (
              <p role="alert" className="text-ui text-destructive">
                {anthropicProviderMessage}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={closeAnthropicProviderDialog}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => void saveAnthropicProviderCredentials()}
              disabled={
                providerListStatus !== "ready" ||
                !selectedAnthropicProvider ||
                (selectedProvider?.kind !== "custom" && !anthropicApiKey.trim()) ||
                savingAnthropicProvider
              }
            >
              {selectedProvider?.kind === "custom"
                ? t("aiTools.otherProviders.saveConfiguration")
                : t("aiTools.otherProviders.saveKey")}
            </Button>
          </DialogFooter>
        </Dialog>

        {terminalPreset && (
          <Suspense fallback={null}>
            <TerminalModal preset={terminalPreset} onClose={handleTerminalClose} />
          </Suspense>
        )}

        {chatgptModalOpen && (
          <Suspense fallback={null}>
            <ChatGPTLoginModal
              open={chatgptModalOpen}
              onClose={() => {
                setChatgptModalOpen(false);
                void fetchStatus();
              }}
              onConnected={() => {
                setChatgptModalOpen(false);
                void refreshAfterAccountChange();
              }}
            />
          </Suspense>
        )}

        {deviceLoginModalOpen && (
          <Suspense fallback={null}>
            <CodexDeviceLoginModal
              open={deviceLoginModalOpen}
              onClose={() => {
                setDeviceLoginModalOpen(false);
                void fetchStatus();
              }}
              onConnected={() => {
                setDeviceLoginModalOpen(false);
                void refreshAfterAccountChange();
              }}
            />
          </Suspense>
        )}

        {logoutConfig && (
          <RomeConfirmDialog
            open
            icon={logoutConfig.icon}
            title={t(logoutConfig.titleKey)}
            description={logoutError ?? logoutDescription}
            confirmLabel={t("aiTools.logOut")}
            destructive
            confirmDisabled={logoutPending || waitingForDefault}
            onConfirm={() => void handleLogout()}
            onCancel={() => setLogoutProvider(null)}
          >
            {moveCheckbox(logoutOutcomeNow, logoutPending || waitingForDefault)}
            <DefaultProviderReadError decision={defaultDecision} />
          </RomeConfirmDialog>
        )}

        {configuredAnthropicProvider && (
          <RomeConfirmDialog
            open={removeAnthropicProviderOpen}
            title={t("aiTools.otherProviders.removeConfirm.title", {
              providerName: configuredAnthropicProvider.providerName,
            })}
            description={[
              t("aiTools.otherProviders.removeConfirm.description", {
                providerName: configuredAnthropicProvider.providerName,
              }),
              // Removing the key logs Claude out, as Log out does.
              removeOutcome?.text,
            ]
              .filter(Boolean)
              .join(" ")}
            confirmLabel={t("common.remove")}
            destructive
            confirmDisabled={savingAnthropicProvider || waitingForDefault}
            onConfirm={() => void clearAnthropicProviderCredentials()}
            onCancel={() => setRemoveAnthropicProviderOpen(false)}
          >
            {removeAnthropicProviderError && (
              <p role="alert" className="text-ui text-destructive">
                {removeAnthropicProviderError}
              </p>
            )}
            {moveCheckbox(removeOutcome, savingAnthropicProvider || waitingForDefault)}
            <DefaultProviderReadError decision={defaultDecision} />
          </RomeConfirmDialog>
        )}
      </PanelSection>
    </PanelMeasure>
  );

  if (!showHeader) return panel;

  return (
    <SettingsGroup
      title={t("aiTools.title")}
      actions={
        <>
          {refreshError ? (
            <p role="alert" className="text-ui text-destructive">
              {refreshError}
            </p>
          ) : null}
          {showUsage && <LastChecked at={lastCheckedAt} />}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleRefresh()}
            disabled={refreshPending || checkingAnthropicProviderRemoval}
            className="text-muted-foreground"
          >
            {refreshPending ? (
              <Spinner data-icon="inline-start" size="sm" aria-hidden />
            ) : (
              <RefreshCw data-icon="inline-start" className="size-4" aria-hidden />
            )}
            {refreshPending ? t("aiTools.refreshing") : t("aiTools.refresh")}
          </Button>
        </>
      }
    >
      {panel}
    </SettingsGroup>
  );
}
