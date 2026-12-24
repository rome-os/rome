import { ProfileNames } from "@/components/profile-names";
import { DevicesSection } from "@/components/devices-section";
import { TeamSection } from "@/components/team-section";
import { SettingsGroup, SettingsGroupFooter } from "@/components/settings-group";
import { Measure, Section } from "@rome-os/ui/page";
import { useState, useEffect, useId, useRef, type ReactNode } from "react";
import { VoiceConversationRows } from "@/components/voice-conversation-rows";
import { VoiceInputRow } from "@/components/voice-input-row";
import { VoiceTermsRow } from "@/components/voice-terms-row";
import { ComputerUseRow } from "@/components/computer-use-section";
import { ShortcutsGroup } from "@/components/shortcuts-group";
import { ChatListLayoutRow } from "@/components/chat-list-layout-row";
import { SpokenRecapsRows } from "@/components/spoken-recaps-section";
import { Trans, useTranslation } from "react-i18next";
import { Link, Navigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  CLAUDE_OPUS_SELECTION,
  CLAUDE_SONNET_SELECTION,
  CODEX_MEDIUM_SELECTIONS,
  CODEX_STRONG_SELECTIONS,
  MODEL_CATALOG,
  type ModelSelectionId,
} from "@rome/api-types/models";
import type {
  FavorActionAuthorization,
  FavorActionRequestSyncPage,
  FavorActionRequestView,
  FavorBalanceView,
  FavorLedgerKind,
  FavorLedgerPage,
  FavorRechargeCheckout,
  FavorRechargePackList,
  FavorRechargePackView,
} from "@rome/api-types/favors";
import { artifactLocalName } from "@/lib/artifact-name";
import { getApiErrorMessage } from "@/lib/api-error";
import { fetchJson } from "@/lib/fetch-json";
import { awaitsFirstRead } from "@/lib/first-read";
import { setPresentationMode, usePresentationMode } from "@/lib/presentation-mode";
import { relativeTime } from "@/lib/routine-language";
import { cn } from "@/lib/utils";
import {
  Check,
  Coins,
  Copy,
  CreditCard,
  History,
  Languages,
  Monitor,
  Moon,
  Info,
  Palette,
  RefreshCw,
  Sun,
  TriangleAlert,
  WalletCards,
  X,
} from "lucide-react";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Spinner } from "@rome-os/ui/spinner";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ADVANCED_EASTER_EGG_ART,
  ADVANCED_EASTER_EGG_INITIAL_SEQUENCE,
  advanceAdvancedEasterEggSequence,
} from "@/lib/advanced-easter-egg";
import { InlineSkeleton } from "@/components/inline-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { AppKeysRow, VaultRow } from "@/components/app-keys-section";
import { ConnectionsSection } from "@/components/ConnectionsSection";
import { AiToolsPanel } from "@/components/ai-tools-panel";
import { SystemVersionRow } from "@/components/system-upgrade-section";
import { SystemDiagnosisRow } from "@/components/system-diagnosis-section";
import { RelayOwnerFailuresList, type RelayOwnerFailures } from "@/components/relay-owner-failures";
import { useInvalidateSettings, usePatchSettings, useSettings } from "@/hooks/use-settings";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { useTheme } from "@/hooks/use-theme";
import { useVoiceInputInfo } from "@/hooks/use-voice-input-info";
import { StatusIndicator } from "@/lib/connection-status";
import type { ThemePreference } from "@/lib/theme";
import {
  LANGUAGE_LABELS,
  SUPPORTED_LANGUAGES,
  selectAppLanguage,
  type SupportedLanguage,
} from "@/i18n";
import { Page } from "@rome-os/ui/page";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { useSettingsConnections } from "@/hooks/use-settings-connections";

import { ThisMacSettings } from "@/components/this-mac-settings";
import { desktopMacPermissions } from "@/lib/electron-shell";

// ── Types ──────────────────────────────────────────────

interface SettingsData {
  "feedback.agentReportsEnabled"?: boolean;
  showAiToolUsage?: boolean;
  tierModelMappings?: TierModelMappings;
}

type ModelTier = "large" | "medium" | "small";
type ConfigurableProviderId = "openai" | "anthropic";
type TierModelMappings = Partial<
  Record<ConfigurableProviderId, Partial<Record<ModelTier, string>>>
>;

// ── Tabs ───────────────────────────────────────────────

export const TABS = [
  "General",
  "Team",
  "Connections",
  "Devices",
  "This Mac",
  "Favors",
  "Advanced",
] as const;

type Tab = (typeof TABS)[number];

// Favors is hidden from the Settings menu while the feature is not offered.
// `/settings/favors` still opens it, so the feature keeps working for anyone with the link.
const HIDDEN_TABS: ReadonlySet<Tab> = new Set<Tab>(["Favors"]);

/** The tabs the Settings menu lists, in order. */
export function settingsMenuTabs(): readonly Tab[] {
  return TABS.filter((tab) => !HIDDEN_TABS.has(tab) && tabIsAvailable(tab));
}

function tabIsAvailable(tab: Tab) {
  return tab !== "This Mac" || !!desktopMacPermissions();
}

export function tabToSlug(tab: Tab): string {
  return tab.toLowerCase().replace(/\s+/g, "-");
}

export function normalizeTab(value: string | null): Tab | null {
  if (!value) return null;
  return TABS.find((tab) => tabToSlug(tab) === value && tabIsAvailable(tab)) ?? null;
}

// ── Component ──────────────────────────────────────────

export default function SettingsPage() {
  const { t } = useTranslation("settings");
  const params = useParams<{ tab?: string }>();
  const macPermissions = desktopMacPermissions();
  const normalizedTab = normalizeTab(params.tab ?? null);
  const activeTab = normalizedTab ?? TABS[0];

  // The shared /api/settings cache: the sidebar, chat and composer read the
  // same one, so opening Settings does not read it again while it is fresh.
  const settingsQuery = useSettings();
  const invalidateSettings = useInvalidateSettings();
  const patchSettings = usePatchSettings();
  const settings = (settingsQuery.data ?? {}) as SettingsData;
  // The sections take their first values from it, so a cached copy past its
  // freshness waits for the read this visit starts; one still fresh shows at
  // once. Later reads never put the page back to loading.
  const [settled, setSettled] = useState(false);
  if (!settled && settingsQuery.isSuccess && !settingsQuery.isFetching) setSettled(true);
  const loading = !settled && !settingsQuery.isError;
  const loadError =
    !settled && settingsQuery.isError
      ? settingsQuery.error.message || t("page.loadFailedFallback")
      : null;
  const connections = useSettingsConnections(activeTab === "Connections");
  const [saving, setSaving] = useState(false);

  // ── Helpers ──

  async function saveSettings(patch: Record<string, unknown>) {
    setSaving(true);
    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        throw new Error(await getApiErrorMessage(response, t("page.saveFailedFallback")));
      }
      patchSettings(patch);
      invalidateSettings();
      toast.success(t("page.savedFlash"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("page.saveFailedFallback"), {
        action: {
          label: t("page.retry"),
          onClick: () => void saveSettings(patch),
        },
      });
    } finally {
      setSaving(false);
    }
  }

  // ── Render ──

  // Unknown settings slugs are not pages. Redirect them to the canonical
  // default instead of rendering General under a stale URL.
  // Chat rules moved from their own tab onto each connection's page.
  if (params.tab === "channels") {
    return <Navigate to="/settings/connections" replace />;
  }
  // AI Tools moved from its own tab to the top of General.
  if (params.tab === "ai-tools") {
    return <Navigate to="/settings/general" replace />;
  }
  if (params.tab && !normalizedTab) {
    return <Navigate to="/settings/general" replace />;
  }

  return (
    <Page>
      {activeTab === "General" && <GeneralSection />}
      {activeTab === "Team" && (
        <Measure>
          <TeamSection />
        </Measure>
      )}
      {activeTab === "Connections" && (
        <ConnectionsSection
          kinds={connections.kinds}
          connections={connections.connections}
          addByUrl={connections.addByUrl}
          loading={connections.loading}
          error={connections.error}
          onRefresh={connections.refresh}
          onFlash={(message) => toast.error(message)}
        />
      )}
      {activeTab === "Devices" && (
        <Measure>
          <DevicesSection />
        </Measure>
      )}
      {activeTab === "This Mac" && macPermissions && (
        <Measure>
          <ThisMacSettings bridge={macPermissions} />
        </Measure>
      )}
      {activeTab === "Favors" && (
        <Measure>
          <FavorsSection />
        </Measure>
      )}
      {activeTab === "Advanced" && (
        <AdvancedSection
          settings={loading || loadError ? null : settings}
          loadError={loadError}
          onRetry={() => void settingsQuery.refetch()}
          onSave={saveSettings}
          saving={saving}
        />
      )}
    </Page>
  );
}

/**
 * The General tab: the AI accounts Rome runs on, then how the dashboard looks
 * and, in the Mac app, its shortcuts.
 */
function GeneralSection() {
  const { t } = useTranslation("settings");
  // Null until the settings are read: the account cards wait for it, so
  // usage never flashes in for a guardian who turned it off.
  const query = useSettings();
  const settings = query.data as SettingsData | undefined;
  const showUsage = settings
    ? (settings.showAiToolUsage ?? true)
    : awaitsFirstRead(query)
      ? null
      : false;
  return (
    <Measure>
      <Section className="gap-8">
        <AiToolsPanel showRomeCredits showUsage={showUsage} />
        <ProfileNames />
        <SettingsGroup title={t("appearance.title")}>
          <AppearanceRows />
        </SettingsGroup>
        <ShortcutsGroup />
      </Section>
    </Measure>
  );
}

/**
 * The appearance rows, on the kit's Form layout: `FormRows` caps the reading
 * measure and each `FormRow` carries one setting, label left and control right.
 *
 * Rows rather than stacked fields, because a guardian returns here to change
 * one setting at a time, and every row saves itself the moment it changes.
 */
function AppearanceRows() {
  const { t, i18n } = useTranslation("settings");
  const { theme, setTheme, themes, preference, setPreference } = useTheme();
  const uid = useId();

  const currentLang: SupportedLanguage = (SUPPORTED_LANGUAGES as readonly string[]).includes(
    i18n.resolvedLanguage ?? "",
  )
    ? (i18n.resolvedLanguage as SupportedLanguage)
    : "en";

  const modeIcon =
    preference === "dark" ? <Moon /> : preference === "light" ? <Sun /> : <Monitor />;

  return (
    <FormRows>
      <FormRow>
        <FormRowIcon>
          <Languages />
        </FormRowIcon>
        <FormRowHeading>
          <FormRowLabel htmlFor={`${uid}-language`}>{t("appearance.language.title")}</FormRowLabel>
        </FormRowHeading>
        <FormRowControl>
          <Select value={currentLang} onValueChange={selectAppLanguage}>
            {/* `aria-label` alongside the label element: a Radix trigger is a
              `button`, and a button takes its accessible name from its own
              content, so the visible label would leave the name reading as the
              selected value. */}
            <SelectTrigger id={`${uid}-language`} aria-label={t("appearance.language.title")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {SUPPORTED_LANGUAGES.map((lang) => (
                <SelectItem key={lang} value={lang}>
                  {LANGUAGE_LABELS[lang]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>

      <FormRow>
        <FormRowIcon>
          <Palette />
        </FormRowIcon>
        <FormRowHeading>
          <FormRowLabel htmlFor={`${uid}-theme`}>{t("appearance.theme.title")}</FormRowLabel>
        </FormRowHeading>
        <FormRowControl>
          <Select value={theme} onValueChange={(next) => setTheme(next)}>
            <SelectTrigger id={`${uid}-theme`} aria-label={t("appearance.theme.title")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {themes.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>

      <FormRow>
        <FormRowIcon>{modeIcon}</FormRowIcon>
        <FormRowHeading>
          <FormRowLabel htmlFor={`${uid}-mode`}>{t("appearance.mode.title")}</FormRowLabel>
        </FormRowHeading>
        <FormRowControl>
          <Select
            value={preference}
            onValueChange={(next) => setPreference(next as ThemePreference)}
          >
            <SelectTrigger id={`${uid}-mode`} aria-label={t("appearance.mode.title")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value="system">
                <Monitor />
                {t("appearance.mode.system")}
              </SelectItem>
              <SelectItem value="light">
                <Sun />
                {t("appearance.mode.light")}
              </SelectItem>
              <SelectItem value="dark">
                <Moon />
                {t("appearance.mode.dark")}
              </SelectItem>
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>

      <ChatListLayoutRow />
    </FormRows>
  );
}

function favorDisplayTitle(request: FavorActionRequestView): string {
  const title = request.displayPayload.title;
  return typeof title === "string" && title.trim() ? title : artifactLocalName(request.actionName);
}

function favorDisplaySummary(request: FavorActionRequestView): string | null {
  const summary = request.displayPayload.summary;
  return typeof summary === "string" && summary.trim() ? summary : null;
}

function favorDisplayFields(
  request: FavorActionRequestView,
): Array<{ label: string; value: string }> {
  const fields = request.displayPayload.fields;
  if (!Array.isArray(fields)) return [];
  return fields.flatMap((field) => {
    if (!field || typeof field !== "object") return [];
    const record = field as Record<string, unknown>;
    if (typeof record.label !== "string") return [];
    const value = record.value;
    return [{ label: record.label, value: value == null ? "" : String(value) }];
  });
}

function favorDate(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString();
}

function favorRequestStatusLabel(request: FavorActionRequestView): string {
  if (request.status === "settled") {
    if (request.dispatchStatus === "succeeded") return "Completed";
    if (request.dispatchStatus === "action_failed") return "Action failed";
    if (request.dispatchStatus === "claimed") return "Running";
    return "Queued";
  }
  if (request.status === "pending") return "Pending payment";
  return request.status.charAt(0).toUpperCase() + request.status.slice(1);
}

function favorLedgerKindLabel(kind: FavorLedgerKind): string {
  return kind
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function FavorRequestRow({
  request,
  canDecide,
  busy,
  onPay,
  onDecline,
}: {
  request: FavorActionRequestView;
  canDecide: boolean;
  busy: string | null;
  onPay: (request: FavorActionRequestView) => void;
  onDecline: (request: FavorActionRequestView) => void;
}) {
  const { t } = useTranslation("settings");
  const fields = favorDisplayFields(request);
  const summary = favorDisplaySummary(request);
  const payBusy = busy === `pay:${request.id}`;
  const declineBusy = busy === `decline:${request.id}`;

  return (
    <div className="border-b border-border py-4 last:border-b-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-ui text-foreground">{favorDisplayTitle(request)}</h3>
            <span className="rounded-8 bg-surface-muted px-2 py-1 text-badge text-muted-foreground">
              {favorRequestStatusLabel(request)}
            </span>
          </div>
          {summary && <p className="mt-1 text-ui text-muted-foreground">{summary}</p>}
          {fields.length > 0 && (
            <dl className="mt-3 grid gap-2 text-ui sm:grid-cols-2">
              {fields.map((field) => (
                <div key={`${request.id}:${field.label}`} className="min-w-0">
                  <dt className="text-aux text-muted-foreground first-letter:uppercase">
                    {field.label}
                  </dt>
                  <dd className="truncate text-foreground" title={field.value}>
                    {field.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <p className="mt-3 text-aux text-muted-foreground">
            {request.requesterAppId} · {favorDate(request.updatedAt)}
          </p>
          {request.failureReason && (
            <p className="mt-2 text-ui text-destructive">{request.failureReason}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-ui text-foreground">{request.amount} favors</span>
          {canDecide && (
            <>
              <Button
                type="button"
                size="sm"
                onClick={() => onPay(request)}
                disabled={busy !== null}
                aria-label={payBusy ? t("favors.payingApprovalRequest") : undefined}
              >
                {payBusy ? (
                  <Spinner
                    data-icon="inline-start"
                    size="sm"
                    label={t("favors.payingApprovalRequest")}
                  />
                ) : (
                  <Check data-icon="inline-start" />
                )}
                Pay
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onDecline(request)}
                disabled={busy !== null}
                aria-label={declineBusy ? t("favors.decliningApprovalRequest") : undefined}
              >
                {declineBusy ? (
                  <Spinner
                    data-icon="inline-start"
                    size="sm"
                    label={t("favors.decliningApprovalRequest")}
                  />
                ) : (
                  <X data-icon="inline-start" />
                )}
                Decline
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function FavorsSkeleton({ packs }: { packs: number }) {
  return (
    <Section className="gap-8" aria-busy>
      <span role="status" className="sr-only">
        Loading favors...
      </span>
      <div className="grid gap-3 sm:grid-cols-3">
        {["Balance", "Earned", "Spent"].map((label) => (
          <Card key={label}>
            <CardContent>
              <p className="text-ui text-muted-foreground">{label}</p>
              <p className="mt-2 text-title">
                <InlineSkeleton className="h-4 w-16" />
              </p>
              <p className="mt-1 text-aux">
                <InlineSkeleton className="h-3 w-24" />
              </p>
            </CardContent>
          </Card>
        ))}
      </div>
      <Section className="gap-1">
        <h3 className="text-section text-foreground">Recharge</h3>
        {packs === 0 ? (
          <p className="py-4 text-ui">
            <InlineSkeleton className="h-3.5 w-56 max-w-full" />
          </p>
        ) : (
          <div className="grid gap-2 py-4 sm:grid-cols-2">
            {Array.from({ length: packs }, (_, index) => (
              <Skeleton key={index} className="h-[var(--control-h-md)]" />
            ))}
          </div>
        )}
      </Section>
      <Section className="gap-1">
        <h3 className="text-section text-foreground">Awaiting your payment decision</h3>
        <p className="py-4 text-ui">
          <InlineSkeleton className="h-3.5 w-56 max-w-full" />
        </p>
      </Section>
    </Section>
  );
}

function FavorsSection() {
  const { t } = useTranslation("settings");
  const query = useQuery({
    queryKey: ["settings", "favors"],
    queryFn: async () => {
      const [balance, actionRequests, ledger, recharge] = await Promise.all([
        fetchJson<FavorBalanceView>("/api/favors/balance", {
          fallback: "Failed to load favor balance.",
        }),
        fetchJson<FavorActionRequestSyncPage>("/api/favors/action-requests", {
          fallback: "Failed to load favor requests.",
        }),
        fetchJson<FavorLedgerPage>("/api/favors/ledger", {
          fallback: "Failed to load favor ledger.",
        }),
        fetchJson<FavorRechargePackList>("/api/favors/recharge", {
          fallback: "Failed to load favor recharge packs.",
        }),
      ]);
      return {
        balance,
        requests: actionRequests.requests ?? [],
        ledger: ledger.entries ?? [],
        packs: recharge.packs ?? [],
      };
    },
  });
  const [busyRequest, setBusyRequest] = useState<string | null>(null);
  const [busyPack, setBusyPack] = useState<string | null>(null);
  const skeletonPacks = useRememberedCount("favors.packs", query.data?.packs.length, 2);

  async function resolveRequest(request: FavorActionRequestView, decision: "pay" | "decline") {
    setBusyRequest(`${decision}:${request.id}`);
    try {
      const result = await fetchJson<FavorActionAuthorization>(
        `/api/favors/action-requests/${request.id}/${decision}`,
        {
          method: "POST",
          fallback: `Failed to ${decision} favor request.`,
        },
      );
      if (result.authorizationUrl) {
        window.location.assign(result.authorizationUrl);
        return;
      }
      toast.success(decision === "pay" ? "Favor request paid" : "Favor request declined");
      await query.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${decision} favor request.`);
    } finally {
      setBusyRequest(null);
    }
  }

  async function startRecharge(pack: FavorRechargePackView) {
    setBusyPack(pack.id);
    try {
      const result = await fetchJson<FavorRechargeCheckout>("/api/favors/recharge", {
        method: "POST",
        json: { packId: pack.id },
        fallback: "Failed to start favor recharge.",
      });
      window.location.assign(result.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start favor recharge.");
      setBusyPack(null);
    }
  }

  if (query.isLoading) return <FavorsSkeleton packs={skeletonPacks} />;

  if (query.isError || !query.data) {
    return (
      <Card>
        <CardContent>
          <p className="text-ui text-destructive">
            {query.error instanceof Error ? query.error.message : "Failed to load favors."}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => void query.refetch()}
          >
            <RefreshCw data-icon="inline-start" />
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  const { balance, requests, ledger, packs } = query.data;
  const pending = requests.filter(
    (request) => request.status === "pending" && request.payerUserId === balance.userId,
  );
  const failed = requests.filter(
    (request) =>
      request.dispatchStatus === "action_failed" && request.requestorUserId === balance.userId,
  );
  const history = requests.filter((request) => request.status !== "pending");

  return (
    <Section className="gap-8">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardContent>
            <div className="flex items-center gap-2 text-ui text-muted-foreground">
              <WalletCards className="size-4" />
              Balance
            </div>
            <p className="mt-2 text-title tabular-nums text-foreground">{balance.available}</p>
            <p className="mt-1 text-aux text-muted-foreground">available favors</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <div className="flex items-center gap-2 text-ui text-muted-foreground">
              <Coins className="size-4" />
              Earned
            </div>
            <p className="mt-2 text-title tabular-nums text-foreground">{balance.lifetimeEarned}</p>
            <p className="mt-1 text-aux text-muted-foreground">lifetime favors</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <div className="flex items-center gap-2 text-ui text-muted-foreground">
              <History className="size-4" />
              Spent
            </div>
            <p className="mt-2 text-title tabular-nums text-foreground">{balance.lifetimeSpent}</p>
            <p className="mt-1 text-aux text-muted-foreground">lifetime favors</p>
          </CardContent>
        </Card>
      </div>

      <Section className="gap-1">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-section text-foreground">Recharge</h3>
          <CreditCard className="size-4 text-muted-foreground" />
        </div>
        {packs.length === 0 ? (
          <p className="py-4 text-ui text-muted-foreground">No recharge packs configured.</p>
        ) : (
          <div className="grid gap-2 py-4 sm:grid-cols-2">
            {packs.map((pack) => (
              <Button
                key={pack.id}
                type="button"
                variant="outline"
                align="between"
                onClick={() => void startRecharge(pack)}
                disabled={busyPack !== null}
                aria-label={busyPack === pack.id ? t("favors.startingPackPurchase") : undefined}
              >
                <span>{pack.favors.toLocaleString()} favors</span>
                {pack.displayPrice ? (
                  <span className="ml-auto text-aux text-muted-foreground">
                    {pack.displayPrice}
                  </span>
                ) : null}
                {busyPack === pack.id ? (
                  <Spinner label={t("favors.startingPackPurchase")} />
                ) : (
                  <CreditCard />
                )}
              </Button>
            ))}
          </div>
        )}
      </Section>

      <Section className="gap-1">
        <div>
          <h3 className="text-section text-foreground">Awaiting your payment decision</h3>
        </div>
        {pending.length === 0 ? (
          <p className="py-4 text-ui text-muted-foreground">No pending favor requests.</p>
        ) : (
          pending.map((request) => (
            <FavorRequestRow
              key={request.id}
              request={request}
              canDecide
              busy={busyRequest}
              onPay={(next) => void resolveRequest(next, "pay")}
              onDecline={(next) => void resolveRequest(next, "decline")}
            />
          ))
        )}
      </Section>

      {failed.length > 0 && (
        <Section className="gap-1">
          <div>
            <h3 className="text-section text-foreground">Failed owner-side actions</h3>
          </div>
          {failed.map((request) => (
            <FavorRequestRow
              key={request.id}
              request={request}
              canDecide={false}
              busy={busyRequest}
              onPay={(next) => void resolveRequest(next, "pay")}
              onDecline={(next) => void resolveRequest(next, "decline")}
            />
          ))}
        </Section>
      )}

      <Section className="gap-1">
        <div>
          <h3 className="text-section text-foreground">Paid action requests</h3>
        </div>
        {history.length === 0 ? (
          <p className="py-4 text-ui text-muted-foreground">No paid action requests yet.</p>
        ) : (
          history.map((request) => (
            <FavorRequestRow
              key={request.id}
              request={request}
              canDecide={false}
              busy={busyRequest}
              onPay={(next) => void resolveRequest(next, "pay")}
              onDecline={(next) => void resolveRequest(next, "decline")}
            />
          ))
        )}
      </Section>

      <Section className="gap-1">
        <div>
          <h3 className="text-section text-foreground">Ledger</h3>
        </div>
        {ledger.length === 0 ? (
          <p className="py-4 text-ui text-muted-foreground">No ledger entries yet.</p>
        ) : (
          <div className="divide-y divide-border">
            {ledger.map((entry) => (
              <div key={entry.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-ui text-foreground">
                    {favorLedgerKindLabel(entry.kind)}
                  </p>
                  <p className="text-aux text-muted-foreground">{favorDate(entry.createdAt)}</p>
                </div>
                <span
                  className={cn(
                    "shrink-0 text-ui",
                    entry.amount >= 0 ? "text-success-fg" : "text-foreground",
                  )}
                >
                  {entry.amount >= 0 ? "+" : ""}
                  {entry.amount}
                </span>
              </div>
            ))}
          </div>
        )}
      </Section>
    </Section>
  );
}

function AdvancedSection({
  settings,
  loadError,
  onRetry,
  onSave,
  saving,
}: {
  /** Null while they load or after that failed. Only the controls that show one wait for them. */
  settings: SettingsData | null;
  /** Why the settings could not load. The other rows keep working, with what was typed in them. */
  loadError: string | null;
  onRetry: () => void;
  onSave: (p: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useTranslation("settings");
  const [showEasterEgg, setShowEasterEgg] = useState(false);
  const sequenceRef = useRef(ADVANCED_EASTER_EGG_INITIAL_SEQUENCE);
  const failure = loadError === null ? null : { message: loadError, onRetry };

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const result = advanceAdvancedEasterEggSequence(sequenceRef.current, event);
      sequenceRef.current = result.state;
      if (result.unlocked) {
        setShowEasterEgg(true);
      }
    }

    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  return (
    <Measure>
      <Section className="gap-8">
        <SettingsGroup title={t("system.title")}>
          <FormRows>
            <SystemVersionRow />
            <SystemDiagnosisRow details={<RelayHealthSection />} />
            <ComputerUseRow />
          </FormRows>
        </SettingsGroup>
        <VoiceSection />
        <FeaturesSection />
        <AccessControlSection
          settings={settings}
          failure={failure}
          onSave={onSave}
          saving={saving}
        />
        <DeveloperSettingsSection
          settings={settings}
          failure={failure}
          onSave={onSave}
          saving={saving}
        />
        {showEasterEgg && <AdvancedEasterEggOverlay onClose={() => setShowEasterEgg(false)} />}
      </Section>
    </Measure>
  );
}

/** Presentation mode is a per-browser rendering preference (localStorage via
 * `@/lib/presentation-mode`), not a guardian setting — deliberately no `onSave`,
 * nothing goes to `/api/settings`. It masks pinned-agent identity across chat
 * surfaces so screen recordings look like a normal conversation. */
function PresentationModeRow() {
  const { t } = useTranslation("settings");
  const enabled = usePresentationMode();

  return (
    <SettingsToggleRow
      title={t("advanced.presentationMode.title")}
      description={t("advanced.presentationMode.description")}
      label={t("advanced.presentationMode.toggleLabel")}
      checked={enabled}
      onChange={setPresentationMode}
    />
  );
}

/** Why the settings behind a row could not load, and how to ask again. */
interface SettingsFailure {
  message: string;
  onRetry: () => void;
}

function SettingsToggleRow({
  title,
  description,
  label,
  checked,
  failure = null,
  onChange,
  disabled,
}: {
  title: string;
  description?: string;
  label: string;
  /** Null while the value loads. */
  checked: boolean | null;
  /** Shown in the row instead of its description and switch. */
  failure?: SettingsFailure | null;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  return (
    <FormRow>
      <FormRowHeading>
        <FormRowLabel htmlFor={id}>{title}</FormRowLabel>
        {failure ? (
          <FormRowDescription role="alert" className="text-destructive-fg">
            {failure.message}
          </FormRowDescription>
        ) : (
          description && <FormRowDescription>{description}</FormRowDescription>
        )}
      </FormRowHeading>
      <FormRowControl>
        {failure ? (
          <Button type="button" variant="outline" size="sm" onClick={failure.onRetry}>
            {t("page.retry")}
          </Button>
        ) : checked === null ? (
          <Skeleton className="h-4.5 w-[var(--switch-width-md)] rounded-full" />
        ) : (
          <Switch
            id={id}
            aria-label={label}
            checked={checked}
            onCheckedChange={onChange}
            disabled={disabled}
          />
        )}
      </FormRowControl>
    </FormRow>
  );
}

function DeveloperSettingsSection({
  settings,
  failure,
  onSave,
  saving,
}: {
  settings: SettingsData | null;
  failure: SettingsFailure | null;
  onSave: (p: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useTranslation("settings");

  return (
    <SettingsGroup title={t("advanced.developerSettings.title")}>
      <FormRows>
        <AiToolUsageAdvancedSection
          settings={settings}
          failure={failure}
          onSave={onSave}
          saving={saving}
        />
        <TierModelMappingsRow settings={settings} onSave={onSave} saving={saving} />
      </FormRows>
    </SettingsGroup>
  );
}

/** The provider's own ID of a model selection, as a tier mapping takes it. */
const modelIdOf = (id: ModelSelectionId) =>
  MODEL_CATALOG.find((entry) => entry.id === id)?.modelId ?? id;

const TIER_MODEL_MAPPING_FIELDS: Array<{
  provider: ConfigurableProviderId;
  tier: ModelTier;
  placeholder: string;
}> = [
  { provider: "openai", tier: "large", placeholder: modelIdOf(CODEX_STRONG_SELECTIONS[0]) },
  { provider: "openai", tier: "medium", placeholder: modelIdOf(CODEX_MEDIUM_SELECTIONS[0]) },
  { provider: "openai", tier: "small", placeholder: "gpt-6-luna" },
  { provider: "anthropic", tier: "large", placeholder: modelIdOf(CLAUDE_OPUS_SELECTION) },
  { provider: "anthropic", tier: "medium", placeholder: modelIdOf(CLAUDE_SONNET_SELECTION) },
  { provider: "anthropic", tier: "small", placeholder: "claude-haiku-5-5" },
];

function normalizeTierModelMappings(value: unknown): TierModelMappings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};

  const mappings: TierModelMappings = {};
  for (const provider of ["openai", "anthropic"] as const) {
    const providerMappings = (value as Record<string, unknown>)[provider];
    if (
      !providerMappings ||
      typeof providerMappings !== "object" ||
      Array.isArray(providerMappings)
    ) {
      continue;
    }
    for (const tier of ["large", "medium", "small"] as const) {
      const model = (providerMappings as Record<string, unknown>)[tier];
      if (typeof model === "string" && model.trim()) {
        mappings[provider] = { ...mappings[provider], [tier]: model.trim() };
      }
    }
  }
  return mappings;
}

/**
 * Model ID mappings change the model every chat runs on, and a wrong ID stops
 * chats from answering. So Developer settings shows one row with a danger
 * mark, and the fields open in a side sheet.
 */
function TierModelMappingsRow({
  settings,
  onSave,
  saving,
}: {
  settings: SettingsData | null;
  onSave: (p: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const [mappings, setMappings] = useState(() =>
    normalizeTierModelMappings(settings?.tierModelMappings),
  );

  // Each opening starts from what is saved, not from edits left unsaved.
  function openSheet() {
    setMappings(normalizeTierModelMappings(settings?.tierModelMappings));
    setOpen(true);
  }

  function update(provider: ConfigurableProviderId, tier: ModelTier, model: string) {
    setMappings((current) => ({
      ...current,
      [provider]: { ...current[provider], [tier]: model },
    }));
  }

  function save() {
    const normalized = normalizeTierModelMappings(mappings);
    setMappings(normalized);
    void onSave({ tierModelMappings: normalized });
  }

  return (
    <>
      <FormRow>
        <FormRowHeading>
          <div className="flex flex-wrap items-center gap-2">
            <FormRowLabel>{t("advanced.tierModelMappings.title")}</FormRowLabel>
            <Badge variant="destructive">
              <TriangleAlert aria-hidden />
              {t("advanced.tierModelMappings.danger")}
            </Badge>
          </div>
          <FormRowDescription>{t("advanced.tierModelMappings.warning")}</FormRowDescription>
        </FormRowHeading>
        <FormRowControl>
          {/* Reopening during a save would copy the settings from before it. */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openSheet}
            disabled={saving || settings === null}
          >
            {t("advanced.tierModelMappings.edit")}
          </Button>
        </FormRowControl>
      </FormRow>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel={t("advanced.tierModelMappings.title")}
        widthClassName="w-full max-w-md"
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 pt-safe">
          <SheetTitle className="flex-1 truncate text-title text-foreground">
            {t("advanced.tierModelMappings.title")}
          </SheetTitle>
          <IconButton
            size="sm"
            label={t("advanced.tierModelMappings.close")}
            icon={<X />}
            onClick={() => setOpen(false)}
          />
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <Alert variant="destructive">
            <TriangleAlert aria-hidden />
            <AlertDescription>{t("advanced.tierModelMappings.warning")}</AlertDescription>
          </Alert>
          {TIER_MODEL_MAPPING_FIELDS.map(({ provider, tier, placeholder }) => {
            const id = `tier-model-${provider}-${tier}`;
            return (
              <Field key={id}>
                <FieldLabel htmlFor={id}>
                  {t(`advanced.tierModelMappings.${provider}.${tier}`)}
                </FieldLabel>
                <Input
                  id={id}
                  value={mappings[provider]?.[tier] ?? ""}
                  placeholder={placeholder}
                  onChange={(event) => update(provider, tier, event.target.value)}
                  disabled={saving}
                />
              </Field>
            );
          })}
          <p className="text-aux text-muted-foreground">
            {t("advanced.tierModelMappings.description")}
          </p>
          <Button type="button" size="sm" onClick={save} disabled={saving}>
            {t("advanced.tierModelMappings.save")}
          </Button>
        </div>
      </Sheet>
    </>
  );
}

// ── Relay health (Developer Settings) ──────────────────

/** Mirrors RelayStatus from @rome/core (packages/core/src/relay/settings.ts). */
interface RelayHealth {
  configured: boolean;
  drainUrl: string | null;
  depositUrl: string | null;
  targetApp: string | null;
  backlog: number | null;
  state: "connected" | "notConnected" | "reconnecting" | "retrying";
  nextAttemptAt: number | null;
  failure: {
    seq: number | null;
    status: number | null;
    error: string | null;
  } | null;
  /** Absent from a core that predates it. */
  ownerFailures?: RelayOwnerFailures[];
}

function RelayHealthSection() {
  const { t } = useTranslation("settings");
  const query = useQuery({
    queryKey: ["integrations", "relay"] as const,
    refetchInterval: 5_000,
    queryFn: ({ signal }) =>
      fetchJson<{ relay: RelayHealth | null }>("/api/integrations/relay", {
        signal,
        fallback: t("advanced.relayHealth.loadFailed"),
      }),
  });
  const relay = query.data?.relay ?? null;

  return (
    <div>
      <div className="mb-4 flex items-center gap-2">
        <h3 className="text-ui text-foreground">{t("advanced.relayHealth.title")}</h3>
        {relay && (
          <StatusIndicator
            status={
              !relay.configured
                ? {
                    label: t("advanced.relayHealth.status.notConfigured"),
                    tone: "muted",
                  }
                : relay.state === "retrying"
                  ? {
                      label: t("advanced.relayHealth.status.retrying"),
                      tone: "attention",
                    }
                  : relay.state === "reconnecting"
                    ? {
                        label: t("advanced.relayHealth.status.reconnecting"),
                        tone: "attention",
                      }
                    : relay.state === "connected"
                      ? {
                          label: t("advanced.relayHealth.status.connected"),
                          tone: "success",
                        }
                      : {
                          label: t("advanced.relayHealth.status.notConnected"),
                          tone: "attention",
                        }
            }
          />
        )}
      </div>
      {query.isLoading ? (
        <p className="text-ui text-muted-foreground">{t("advanced.relayHealth.loading")}</p>
      ) : query.error ? (
        <p className="text-ui text-destructive-fg">
          {query.error instanceof Error
            ? query.error.message
            : t("advanced.relayHealth.loadFailed")}
        </p>
      ) : !relay?.configured ? (
        <p className="text-ui text-muted-foreground">
          {t("advanced.relayHealth.notConfiguredHint")}
        </p>
      ) : (
        <Card>
          <CardContent>
            <dl className="space-y-3 text-ui">
              <RelayHealthRow label={t("advanced.relayHealth.depositUrl")}>
                {relay.depositUrl ? (
                  <span className="flex items-center gap-1">
                    <span className="break-all font-mono text-aux">{relay.depositUrl}</span>
                    <CopyValueButton value={relay.depositUrl} />
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </RelayHealthRow>
              <RelayHealthRow label={t("advanced.relayHealth.drainUrl")}>
                <span className="break-all font-mono text-aux">{relay.drainUrl ?? "—"}</span>
              </RelayHealthRow>
              <RelayHealthRow label={t("advanced.relayHealth.targetApp")}>
                {relay.targetApp ?? (
                  <span className="text-warning-fg">{t("advanced.relayHealth.noConsumer")}</span>
                )}
              </RelayHealthRow>
              <RelayHealthRow label={t("advanced.relayHealth.backlog")}>
                {relay.backlog ?? <span className="text-muted-foreground">—</span>}
              </RelayHealthRow>
              {relay.nextAttemptAt != null && (
                <RelayHealthRow label={t("advanced.relayHealth.nextAttempt")}>
                  {relativeTime(new Date(relay.nextAttemptAt).toISOString())}
                </RelayHealthRow>
              )}
              {relay.failure && (
                <RelayHealthRow label={t("advanced.relayHealth.failure")}>
                  <span className="break-all text-destructive-fg">
                    {formatRelayFailure(relay.failure)}
                  </span>
                </RelayHealthRow>
              )}
            </dl>
            <RelayOwnerFailuresList failures={relay.ownerFailures ?? []} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function formatRelayFailure(failure: NonNullable<RelayHealth["failure"]>) {
  const outcome =
    failure.status != null ? `HTTP ${failure.status}` : failure.error || "Unknown error";
  return failure.seq != null ? `Event #${failure.seq}: ${outcome}` : outcome;
}

function RelayHealthRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="text-right text-foreground">{children}</dd>
    </div>
  );
}

function CopyValueButton({ value }: { value: string }) {
  const { t } = useTranslation("settings");
  // When the clipboard is unavailable, the value is still selectable text.
  const { copiedText, copy } = useCopyFeedback();
  const copied = copiedText !== null;

  return (
    <IconButton
      size="sm"
      label={copied ? t("advanced.relayHealth.copied") : t("advanced.relayHealth.copy")}
      icon={copied ? <Check className="text-success-fg" /> : <Copy />}
      onClick={() => void copy(value)}
    />
  );
}

/**
 * The microphone, how Rome speaks in a voice conversation, and the terms list
 * both send. Absent on an instance without voice input.
 */
function VoiceSection() {
  const { t } = useTranslation("settings");
  // Whether Rome Cloud can serve voice input changes, so ask again each time
  // Settings opens. The microphone row shows this answer rather than asking again.
  const info = useVoiceInputInfo({ refetchOnMount: "always" });
  const remembered = useRememberedCount(
    "voice-settings",
    info.data && Number(info.data.available),
    // Rome Cloud offers voice to some accounts only.
    0,
  );
  // Until the first check ends, retries included. A failed one shows the group,
  // whose first row says so, and stays while it is asked again.
  const checking = awaitsFirstRead(info);
  if (checking ? remembered === 0 : !info.isError && info.data?.available === false) return null;

  return (
    <SettingsGroup title={t("voice.title")}>
      <FormRows>
        <VoiceInputRow
          info={info.data}
          failed={!checking && (!info.data || info.isError)}
          checking={checking}
        />
        {/* The group can still turn out not to be offered, so nothing in it acts before that. */}
        <VoiceConversationRows ready={!checking} />
        <VoiceTermsRow ready={!checking} />
      </FormRows>
    </SettingsGroup>
  );
}

/** Switches for what Rome does in chats. */
function FeaturesSection() {
  const { t } = useTranslation("settings");

  return (
    <SettingsGroup title={t("advanced.features.title")}>
      <FormRows>
        <SpokenRecapsRows />
        <PresentationModeRow />
      </FormRows>
    </SettingsGroup>
  );
}

function AiToolUsageAdvancedSection({
  settings,
  failure,
  onSave,
  saving,
}: {
  settings: SettingsData | null;
  failure: SettingsFailure | null;
  onSave: (p: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useTranslation("settings");
  // The guardian's own choice here, over the saved one.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const enabled = settings && (chosen ?? settings.showAiToolUsage ?? true);

  function toggle(next: boolean) {
    setChosen(next);
    void onSave({ showAiToolUsage: next });
  }

  return (
    <SettingsToggleRow
      title={t("advanced.aiToolUsage.title")}
      label={t("advanced.aiToolUsage.toggleLabel")}
      checked={enabled}
      failure={failure}
      onChange={toggle}
      disabled={saving}
    />
  );
}

function AdvancedEasterEggOverlay({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation("settings");
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center overflow-hidden px-4 py-8">
      <div
        className="rome-advanced-easter-egg-backdrop pointer-events-auto absolute inset-0 bg-foreground/55 backdrop-blur-md"
        onClick={onClose}
        aria-hidden="true"
      />
      {/* Decorative easter-egg art: a fixed-dark set piece with a deliberately
          theatrical cast, kept off the elevation scale on purpose. */}
      <div className="rome-advanced-easter-egg pointer-events-auto relative w-full max-w-[min(94vw,1040px)] overflow-hidden rounded-16 border border-surface/[0.08] bg-gradient-to-b from-zinc-900 via-zinc-950 to-black shadow-[0_30px_120px_-20px_rgba(0,0,0,0.85)]">
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-amber-200/50 to-transparent" />
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.06]"
          style={{
            backgroundImage: "radial-gradient(rgba(255,255,255,0.7) 1px, transparent 1px)",
            backgroundSize: "3px 3px",
          }}
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(120% 80% at 50% 0%, rgba(252,211,77,0.06), transparent 60%)",
          }}
          aria-hidden="true"
        />

        <div className="relative flex items-center justify-between border-b border-surface/[0.06] px-6 py-3">
          <div className="flex items-center gap-3">
            <span
              className="rome-advanced-easter-egg-dot inline-block h-1.5 w-1.5 rounded-full bg-warning-bg"
              aria-hidden="true"
            />
            <span className="font-mono text-aux text-subtle-foreground">
              Rome
              <span className="mx-2 text-muted-foreground">/</span>
              <span className="text-subtle-foreground">{t("easterEgg.console")}</span>
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={t("easterEgg.closeLabel")}
            className="rounded-full border border-surface/10 text-subtle-foreground hover:border-surface/30 hover:bg-surface/5"
          >
            <X aria-hidden />
          </Button>
        </div>

        <div className="relative px-6 py-12 sm:py-16">
          {/* The glyph size defines this ASCII artwork, so no typography role can preserve it. */}
          <pre
            aria-label={t("easterEgg.artLabel")}
            className="rome-advanced-easter-egg-art mx-auto max-h-[60vh] overflow-auto whitespace-pre text-center font-mono text-[10px] drop-shadow-[0_1px_0_rgba(0,0,0,0.6)]"
          >
            {ADVANCED_EASTER_EGG_ART}
          </pre>
        </div>

        <div className="relative flex items-center justify-between border-t border-surface/[0.06] px-6 py-3 font-mono text-aux text-muted-foreground">
          <span>{t("easterEgg.estLine")}</span>
          <span className="hidden text-muted-foreground sm:inline">{t("easterEgg.tagline")}</span>
        </div>
      </div>
    </div>
  );
}

// ── Section: Access Control ───────────────────────────

function AccessControlSection({
  settings,
  failure,
  onSave,
  saving,
}: {
  settings: SettingsData | null;
  failure: SettingsFailure | null;
  onSave: (p: Record<string, unknown>) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useTranslation("settings");
  return (
    <SettingsGroup title={t("publicAccess.title")}>
      <FormRows>
        <AppKeysRow />
        <VaultRow />
        <SettingsToggleRow
          title={t("advanced.feedback.agentReports.title")}
          description={t("advanced.feedback.agentReports.description")}
          label={t("advanced.feedback.agentReports.toggleLabel")}
          checked={settings && (settings["feedback.agentReportsEnabled"] ?? true)}
          failure={failure}
          onChange={(enabled) => void onSave({ "feedback.agentReportsEnabled": enabled })}
          disabled={saving}
        />
      </FormRows>
    </SettingsGroup>
  );
}
