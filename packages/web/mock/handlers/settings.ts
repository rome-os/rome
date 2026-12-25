import type {
  DeviceFilesResponse,
  DeviceFolderCreate,
  DeviceFolderCreated,
  DeviceList,
  DevicesStatus,
  FolderDevice,
  LastDevices,
} from "@rome/api-types/devices";
import { validateCustomAnthropicEnv } from "@rome/api-types/anthropic-compatible-env";
import {
  listAnthropicCompatibleProviderSummaries,
  type AnthropicCompatibleProviderSummary,
} from "@rome/api-types/anthropic-compatible-providers";
import { delay, http, HttpResponse } from "msw";
import type { ReleaseNotesRange } from "@rome/api-types/release-notes";
import type { ComputerUseStatus } from "@rome/api-types/computer-use";
import type { VoiceInputInfo } from "@rome/api-types/voice-input";
import {
  VOICE_CONVERSATION_VOICES,
  type VoiceConversationInfo,
} from "@rome/api-types/voice-conversation";
import {
  DEFAULT_RECAP_SETTINGS,
  type RecapSettings,
} from "../../../../rome_apps/system/src/settings";
import type { RomeCreditsResponse, RomeCreditsView } from "@rome/api-types/rome-credits";
import type { DefaultModelProvider } from "@rome/api-types/chat";
import { hasUsableRomeCredits } from "@/components/rome-credits-row";
import type { UpgradeCheck } from "@/hooks/use-system-upgrade";
import type { DefaultProviderState, ProviderOutage } from "@/hooks/use-default-provider";
import type {
  AIToolStatus,
  AnthropicCompatibleConfiguredSummary,
} from "@/components/ai-tools-panel";
import type {
  FavorActionRequestSyncPage,
  FavorActionRequestView,
  FavorBalanceView,
  FavorLedgerEntryView,
  FavorLedgerPage,
  FavorRechargePackList,
  FavorRechargePackView,
} from "@rome/api-types/favors";
import {
  DASHBOARD_ACCESS_MAX_EMAIL_LENGTH,
  DASHBOARD_ACCESS_MAX_EMAILS,
  checkDashboardAccessLimits,
  type DashboardAccessView,
  type TeamInvite,
  type TeamInviteResult,
} from "@rome/api-types/dashboard-access";

// Settings-page fixtures: the AI Tools group on General and the access-control sections of
// Advanced. Both are read-modify-write surfaces, so the stores below are mutable
// and the write routes are real — a toggle that returned a fixed payload would
// leave the control snapping back on the next read.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Fixture clock. Anything the UI compares against "now" — a quota reset, a
 *  next run — has to be generated at load or it decays into the past. */
const fromNow = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
const disconnectedBrowserLastSeen = fromNow(-2 * HOUR);

// ── AI Tools ───────────────────────────────────────────

// Connection states sampled from the source instance. Account identifiers are
// synthetic and quota windows stay relative to the fixture clock.
//
// Windows are anchored to load, not to a date. A quota that resets in the past
// reads as expired and the panel drops the countdown entirely, so a literal
// timestamp would silently stop exercising these meters the day after it was
// written.
const usageWindow = (usedPercent: number, resetsInMs: number) => ({
  usedPercent,
  remainingPercent: 100 - usedPercent,
  resetsAt: fromNow(resetsInMs),
});
const claudeUsage = (
  fiveHour = usageWindow(0, 4 * HOUR + 33 * MINUTE),
  sevenDay = usageWindow(0, 5 * DAY + 16 * HOUR),
): NonNullable<AIToolStatus["usage"]> => ({
  checkedAt: fromNow(-5 * MINUTE),
  source: "claude-cli",
  fiveHour,
  sevenDay,
});
const claudeMax = (usage = claudeUsage()): AIToolStatus => ({
  loggedIn: true,
  email: "guardian@example.com",
  authMethod: "claude.ai",
  accountType: "max",
  usage,
});
const chatgptPlus: AIToolStatus = {
  loggedIn: true,
  email: "guardian@example.com",
  authMode: "chatgpt",
  accountType: "plus",
  usage: {
    checkedAt: fromNow(-40 * MINUTE),
    source: "codex app-server",
    credits: { hasCredits: true, unlimited: false, balance: "1240" },
    fiveHour: usageWindow(18, 3 * HOUR),
    sevenDay: usageWindow(41, 2 * DAY + 4 * HOUR),
  },
};

/**
 * One AI Tools state per name. `?aiTools=<name>` on the mock dashboard's URL
 * seeds it at load, so each card state opens directly; without it the first
 * one stands. Writes still go through the stores below.
 */
interface AiToolsMockState {
  claude: AIToolStatus;
  codex: AIToolStatus;
  configured?: AnthropicCompatibleConfiguredSummary;
  defaultProvider: DefaultModelProvider | null;
  note?: DefaultProviderState["note"];
  credits?: RomeCreditsView | null;
  /** How the status read answers: slow keeps the first load showing. */
  status?: "slow" | "fails";
}

const minimax: AnthropicCompatibleConfiguredSummary = {
  provider: "minimax",
  providerName: "MiniMax",
  hasApiKey: true,
  updatedAt: fromNow(-3 * DAY),
};

const AI_TOOLS_MOCK_STATES: Record<string, AiToolsMockState> = {
  // Claude Max connected and the default, ChatGPT not connected.
  claude: { claude: claudeMax(), codex: { loggedIn: false }, defaultProvider: "anthropic" },
  // Both signed in, ChatGPT the default: Claude offers "Set as default".
  both: { claude: claudeMax(), codex: chatgptPlus, defaultProvider: "openai" },
  // Use ahead of the window's time: amber on the 5-hour window, red on the week.
  pace: {
    claude: claudeMax(
      claudeUsage(usageWindow(40, 3 * HOUR + 10 * MINUTE), usageWindow(83, 2 * DAY)),
    ),
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
  },
  // The 5-hour window is used up.
  limit: {
    claude: claudeMax(
      claudeUsage(usageWindow(100, 2 * HOUR + 10 * MINUTE), usageWindow(64, 4 * DAY)),
    ),
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
  },
  // The usage read failed.
  "usage-error": {
    claude: claudeMax({
      checkedAt: fromNow(-2 * MINUTE),
      source: "claude oauth usage",
      error: "Claude usage request failed with HTTP 429",
    }),
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
  },
  // Signed in, usage not read yet.
  "usage-missing": {
    claude: { ...claudeMax(), usage: undefined },
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
  },
  // Claude's sign-in was revoked; it stays the default.
  reauth: {
    claude: { loggedIn: false, needsReauth: true },
    codex: chatgptPlus,
    defaultProvider: "anthropic",
  },
  // Claude on a MiniMax key, ChatGPT on an OpenAI API key.
  "api-key": {
    claude: { loggedIn: true, authMethod: "stored-compatible", accountType: "MiniMax" },
    codex: { loggedIn: true, authMode: "apikey", accountType: "api_key" },
    configured: minimax,
    defaultProvider: "anthropic",
  },
  // The saved MiniMax key was refused.
  "api-key-expired": {
    claude: { loggedIn: false, needsReauth: true, authMethod: "stored-compatible" },
    codex: { loggedIn: false },
    configured: { ...minimax, needsReauth: true },
    defaultProvider: "anthropic",
  },
  // A key from Rome's environment.
  "env-key": {
    claude: { loggedIn: true, authMethod: "environment", accountType: "API key" },
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
  },
  // No account: Rome credits run the chats.
  none: {
    claude: { loggedIn: false },
    codex: { loggedIn: false },
    defaultProvider: "rome_credits",
  },
  // No account and no Rome credits.
  "none-no-credits": {
    claude: { loggedIn: false },
    codex: { loggedIn: false },
    defaultProvider: null,
    credits: null,
  },
  // Claude was logged out, so ChatGPT took the default.
  note: {
    claude: { loggedIn: false },
    codex: chatgptPlus,
    defaultProvider: "openai",
    note: { from: "anthropic", to: "openai", at: fromNow(-10 * MINUTE) },
  },
  // The first status read has not answered.
  loading: {
    claude: claudeMax(),
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
    status: "slow",
  },
  // The status read fails.
  "status-error": {
    claude: claudeMax(),
    codex: { loggedIn: false },
    defaultProvider: "anthropic",
    status: "fails",
  },
};

const aiToolsMockState =
  AI_TOOLS_MOCK_STATES[
    typeof window === "undefined"
      ? ""
      : (new URLSearchParams(window.location.search).get("aiTools") ?? "")
  ] ?? AI_TOOLS_MOCK_STATES.claude;

const mockQuery = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
/** `?voice=on` on the mock dashboard's URL offers voice in Settings, and `?voice=signed-out`
 *  offers it while Rome Cloud refuses this Rome. Nothing listens or speaks. */
const offersVoice = mockQuery.has("voice");
const voiceSignedOut = mockQuery.get("voice") === "signed-out";

/** `?upgrade=available` on the mock dashboard's URL offers a newer release in the sidebar, and
 *  `?upgrade=short` offers one whose notes have no highlights. */
const offersUpgrade = mockQuery.has("upgrade");
const shortUpgrade = mockQuery.get("upgrade") === "short";
const upgradeTarget = shortUpgrade ? "1.4.1" : "1.4.2";
const RELEASES_URL = "https://github.com/rome-os/rome";
const upgradeHighlights = (texts: string[]): ReleaseNotesRange["highlights"]["en"] =>
  texts.map((text, index) => ({ text, pr: 4001 + index, version: "1.4.2", breaking: false }));
const upgradeNotes: ReleaseNotesRange = {
  status: "complete",
  from: "1.4.0",
  to: upgradeTarget,
  releases: (shortUpgrade ? ["1.4.1"] : ["1.4.2", "1.4.1"]).map((version, index) => ({
    version,
    date: fromNow(-(index + 1) * DAY),
    url: `${RELEASES_URL}/releases/tag/v${version}`,
  })),
  coveredFrom: "1.4.0",
  highlights: shortUpgrade
    ? { en: [], zh: [] }
    : {
        en: upgradeHighlights([
          "You can now connect several Slack workspaces, and disconnecting one leaves the others connected.",
          "You can now connect several Shopify stores, and reconnecting one leaves the others as they are.",
          "When a chat is too large for Rome credits, your next message continues in a new thread.",
          "Large pictures in Rome credits chats are now compressed.",
          "You can branch from an earlier answer after choosing another provider's model.",
          "Pinned chats can be dragged into the order you want.",
        ]),
        zh: upgradeHighlights([
          "你现在可以连接多个 Slack 工作区，断开其中一个不会影响其他工作区。",
          "你现在可以连接多个 Shopify 商店，重新连接其中一个不会影响其他商店。",
          "当聊天内容超出 Rome credits 上限时，你的下一条消息会在新会话中继续。",
          "Rome credits 聊天中的大图片现在会被压缩。",
          "选择其他提供商的模型后，现在也能从之前的回答分支继续。",
          "可以拖动置顶聊天来调整顺序。",
        ]),
      },
  releaseUrl: `${RELEASES_URL}/releases/tag/v${upgradeTarget}`,
  compareUrl: `${RELEASES_URL}/compare/v1.4.0...v${upgradeTarget}`,
};

const aiToolStatus: Record<string, AIToolStatus> = {
  claude: aiToolsMockState.claude,
  codex: aiToolsMockState.codex,
};

// The real catalog, not a copy of it. Building the summaries through the same
// function the route calls means a provider added, renamed or repointed in core
// shows up here for free — and an id that does not exist cannot be typed.
const anthropicProviders: AnthropicCompatibleProviderSummary[] =
  listAnthropicCompatibleProviderSummaries();

// Unconfigured unless the state names a key: a configured Anthropic-compatible
// provider takes over the Claude card. The PUT below makes one stick.
let configuredAnthropic: AnthropicCompatibleConfiguredSummary | null =
  aiToolsMockState.configured ?? null;

// The signup grant is US$10. Part of it is spent so the meter has something to
// show.
const romeCredits: RomeCreditsView | null =
  aiToolsMockState.credits === undefined
    ? {
        grantedMicros: "10000000",
        balanceMicros: "7420000",
        availableMicros: "7420000",
        enabled: true,
        models: ["gpt-6.1-sol", "gpt-6-luna", "gpt-5.6-terra"],
      }
    : aiToolsMockState.credits;

// ── Default provider ───────────────────────────────────

let defaultProvider: DefaultModelProvider | null = aiToolsMockState.defaultProvider;
let defaultNote: DefaultProviderState["note"] = aiToolsMockState.note;

const defaultProviderState = (): DefaultProviderState => {
  // A sign-in that expired still counts, as it does in core.
  const signedIn = (status: AIToolStatus | undefined) =>
    status?.loggedIn === true || status?.needsReauth === true;
  const anthropic = signedIn(aiToolStatus.claude);
  const openai = signedIn(aiToolStatus.codex);
  // Rome credits run chats only while no AI account is logged in.
  const romeCreditsUsable = romeCredits !== null && hasUsableRomeCredits(romeCredits);
  return {
    provider: defaultProvider,
    signedIn: { anthropic, openai, rome_credits: !anthropic && !openai && romeCreditsUsable },
    ...(defaultNote ? { note: defaultNote } : {}),
    followingChats: 4,
    romeCreditsUsable,
    autoModel:
      defaultProvider === "anthropic"
        ? "claude-opus-5-6[1m]"
        : defaultProvider === null
          ? null
          : "gpt-6.3-astra",
  };
};

/** The outage the provider cards chat's notice points at. */
export const MOCK_OUTAGE_ID = "mock-outage-claude-quota";

const outages: ProviderOutage[] = [
  {
    id: MOCK_OUTAGE_ID,
    provider: "anthropic",
    reason: "quota",
    until: fromNow(2 * HOUR),
    chatIds: ["mock-chat-lisbon", "mock-task-question"],
    since: fromNow(-20 * MINUTE),
  },
];

// ── Access control ─────────────────────────────────────

interface PublicAccessConfig {
  allowedApps: string[];
  cloudEmailAccess: Record<string, string[]>;
}

/**
 * App-level access policy. Exported because the app cards project their
 * `accessMode` / `isPublic` / `cloudAllowedEmails` from it rather than carrying
 * their own copy — the access dialog writes here, and the next `/api/apps` read
 * has to agree with what it wrote.
 */
export const publicAccess: { config: PublicAccessConfig } = {
  config: {
    allowedApps: [],
    cloudEmailAccess: {},
  },
};

/** A Rome Cloud picture for the mock, drawn inline so the mock needs no network. */
const cloudPicture = (from: string, to: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="#fff" fill-opacity=".9"/><path d="M12 60c2-12 10-18 20-18s18 6 20 18z" fill="#fff" fill-opacity=".9"/></svg>`,
  )}`;

/** Who may reach the dashboard itself over Rome Cloud, independent of any app. */
const dashboardAccess: DashboardAccessView = {
  // `?team=alone` leaves the guardian with no members, and one invite waiting.
  cloudEmailAccess:
    mockQuery.get("team") === "alone" ? [] : ["partner@example.com", "sitter@example.com"],
  joined: ["partner@example.com"],
  guardian: {
    name: "Ray",
    email: "ray@example.com",
    avatarUrl: cloudPicture("#f59e0b", "#ef4444"),
  },
  // The sitter has not signed in yet, so Rome Cloud gave no picture.
  avatars: { "partner@example.com": cloudPicture("#6366f1", "#06b6d4") },
  invites: [
    {
      id: "invite-1",
      path: "/join/mock-invite-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      url: null,
      expiresAt: fromNow(6 * DAY),
      sentTo: "friend@example.com",
    },
  ],
};

/** A link the mock makes: a fixed-length secret, as core's has. */
function mockInvite(sentTo: string | null, undeliveredTo: string | null = null): TeamInvite {
  const id = `invite-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    path: `/join/${id.padEnd(43, "x").slice(0, 43)}`,
    url: null,
    expiresAt: fromNow(7 * DAY),
    sentTo,
    undeliveredTo,
  };
}

// ── Favors ─────────────────────────────────────────────

const FAVOR_USER_ID = "mock-guardian";

/** Fills the fields the tab never reads, so a request fixture states only what
 *  distinguishes it. */
function favorRequest(
  overrides: Pick<FavorActionRequestView, "id" | "actionName" | "amount" | "createdAt"> &
    Partial<FavorActionRequestView>,
): FavorActionRequestView {
  return {
    payerUserId: FAVOR_USER_ID,
    requestorUserId: "mock-housemate",
    recipientUserId: FAVOR_USER_ID,
    requesterInstanceId: null,
    requesterAppId: "groceries",
    requesterAppIdentity: { displayName: "Groceries" },
    definitionHash: "sha256:mock-definition",
    actionRefHash: `sha256:mock-action-ref-${overrides.id}`,
    displayPayload: {},
    attribution: {},
    taskRef: null,
    status: "pending",
    dispatchStatus: "blocked",
    dispatchAttemptCount: 0,
    dispatchClaimExpiresAt: null,
    idempotencyKey: `mock-idempotency-${overrides.id}`,
    failureReason: null,
    expiresAt: fromNow(22 * HOUR),
    decidedAt: null,
    settledAt: null,
    queuedAt: null,
    dispatchedAt: null,
    completedAt: null,
    updatedAt: overrides.createdAt,
    ...overrides,
  };
}

// The pending request is what makes the pay/decline branch reachable. Its
// `displayPayload` deliberately carries no `title`, which is the case that falls
// back to `actionName` — the field the page reads straight off the wire. The two
// settled requests are what the ledger's debits below point at.
const favorActionRequests: FavorActionRequestView[] = [
  favorRequest({
    id: "favor-request-1",
    actionName: "place_grocery_order",
    amount: 120,
    displayPayload: { summary: "Weekly produce box from the co-op." },
    createdAt: fromNow(-2 * HOUR),
  }),
  favorRequest({
    id: "favor-request-2",
    actionName: "book_house_cleaning",
    amount: 1800,
    displayPayload: { title: "House cleaning", summary: "Fortnightly deep clean." },
    status: "settled",
    dispatchStatus: "succeeded",
    createdAt: fromNow(-6 * DAY),
    decidedAt: fromNow(-6 * DAY),
    settledAt: fromNow(-6 * DAY),
    queuedAt: fromNow(-6 * DAY),
    dispatchedAt: fromNow(-6 * DAY),
    completedAt: fromNow(-6 * DAY),
  }),
  favorRequest({
    id: "favor-request-3",
    actionName: "renew_transit_pass",
    amount: 350,
    displayPayload: { title: "Transit pass" },
    status: "settled",
    dispatchStatus: "succeeded",
    createdAt: fromNow(-12 * DAY),
    decidedAt: fromNow(-12 * DAY),
    settledAt: fromNow(-12 * DAY),
    queuedAt: fromNow(-12 * DAY),
    dispatchedAt: fromNow(-12 * DAY),
    completedAt: fromNow(-12 * DAY),
  }),
];

// Newest first, the order a cursor-paginated ledger returns. Every settled
// request above carries its debit here, so the ledger the tab shows accounts for
// the whole balance rather than only the credits.
const favorLedger: FavorLedgerEntryView[] = [
  {
    id: "favor-ledger-1",
    userId: FAVOR_USER_ID,
    actionRequestId: null,
    rechargeId: "recharge-1",
    amount: 2400,
    kind: "recharge",
    operationKey: "recharge:recharge-1",
    metadata: {},
    createdAt: fromNow(-3 * DAY),
  },
  ...favorActionRequests
    .filter((request) => request.status === "settled")
    .map(
      (request): FavorLedgerEntryView => ({
        id: `favor-ledger-debit-${request.id}`,
        userId: FAVOR_USER_ID,
        actionRequestId: request.id,
        rechargeId: null,
        amount: -request.amount,
        kind: "action_request_debit",
        operationKey: `action_request_debit:${request.id}`,
        metadata: { actionName: request.actionName },
        createdAt: request.settledAt ?? request.createdAt,
      }),
    ),
  {
    id: "favor-ledger-2",
    userId: FAVOR_USER_ID,
    actionRequestId: null,
    rechargeId: null,
    amount: 1000,
    kind: "initial_grant",
    operationKey: `initial_grant:${FAVOR_USER_ID}`,
    metadata: {},
    createdAt: fromNow(-30 * DAY),
  },
];

// Projected from the ledger rather than stated beside it. The balance and the
// ledger render on the same tab, so hand-written totals are a fixture that can
// disagree with itself.
const favorBalance: FavorBalanceView = {
  userId: FAVOR_USER_ID,
  available: favorLedger.reduce((total, entry) => total + entry.amount, 0),
  lifetimeEarned: favorLedger
    .filter((entry) => entry.amount > 0)
    .reduce((total, entry) => total + entry.amount, 0),
  lifetimeSpent: favorLedger
    .filter((entry) => entry.amount < 0)
    .reduce((total, entry) => total - entry.amount, 0),
  updatedAt: fromNow(-2 * HOUR),
};

const favorPacks: FavorRechargePackView[] = [
  { id: "pack-1000", favors: 1000, displayPrice: "$10" },
  { id: "pack-5000", favors: 5000, displayPrice: "$45" },
];

// Folders the chat folder picker browses on the mock MacBook. Keys are real paths.
const macHome = "/Users/ray";
const macFolders: Record<string, string[]> = {
  "/": ["Applications", "Library", "System", "Users"],
  "/Users": ["Shared", "ray"],
  [macHome]: [
    ".cache",
    ".config",
    ".ssh",
    "Applications",
    "Desktop",
    "Documents",
    "Downloads",
    "Library",
    "Movies",
    "Music",
    "Pictures",
    "Public",
    "code",
    "notes",
  ],
  [`${macHome}/code`]: ["rome", "rspack", "midscene", "dotfiles"],
  [`${macHome}/code/rome`]: ["docs", "packages", "rome_apps", "scripts"],
};

function macFiles(path: string | null, includeHidden: boolean): DeviceFilesResponse | null {
  const real = path ? path.replace(/(.)\/+$/, "$1") : macHome;
  const folders = macFolders[real] ?? (real.startsWith(`${macHome}/`) ? [] : null);
  if (!folders) return null;
  const parent = real === "/" ? null : real.slice(0, real.lastIndexOf("/")) || "/";
  return {
    path: real,
    parent,
    // As the route answers: dot entries only on request, then marked.
    entries: [
      ...folders.map((name) => ({ name, type: "dir" as const })),
      ...(real === macHome ? [{ name: ".zshrc", type: "file" as const }] : []),
    ]
      .filter((entry) => includeHidden || !entry.name.startsWith("."))
      .map((entry) => (includeHidden ? { ...entry, hidden: entry.name.startsWith(".") } : entry)),
    truncated: false,
  };
}

/** Same devices as `/api/devices` below, without status: the picker probes none. */
export const pickerDevices: FolderDevice[] = [
  { id: "mac", name: "MacBook Pro", platform: "macos" },
  { id: "linux", name: "Development workstation", platform: "linux" },
  { id: "windows", name: "Windows PC", platform: "windows" },
  { id: "build", name: "Build server", platform: "linux", needsUpdate: true },
  { id: "iphone-a", name: "iPhone 18", platform: "ios" },
  { id: "iphone-b", name: "iPhone 18", platform: "ios" },
];

/** `/api/devices`. Rename and remove change it until the mock reloads. */
const statusDevices: DevicesStatus["devices"] = [
  { id: "mac", name: "MacBook Pro", platform: "macos", status: "connected" },
  { id: "linux", name: "Development workstation", platform: "linux", status: "connected" },
  {
    id: "windows",
    name: "Windows PC",
    platform: "windows",
    status: "not_connected",
    lastSeenAt: fromNow(-2 * HOUR),
  },
  {
    id: "build",
    name: "Build server",
    platform: "linux",
    status: "not_connected",
    lastSeenAt: fromNow(-12 * DAY),
    needsUpdate: true,
  },
  // Two phones with one name, told apart by when each was last active.
  {
    id: "iphone-a",
    name: "iPhone 18",
    platform: "ios",
    status: "not_connected",
    lastSeenAt: fromNow(-25 * MINUTE),
  },
  {
    id: "iphone-b",
    name: "iPhone 18",
    platform: "ios",
    status: "not_connected",
    lastSeenAt: fromNow(-3 * DAY),
  },
];

// The System app serves these; the mock keeps whatever the page last saved.
/** `?recaps=on` turns spoken recaps and their audio on. */
let recapSettings: RecapSettings = {
  ...DEFAULT_RECAP_SETTINGS,
  ...(mockQuery.get("recaps") === "on" ? { enabled: true, createAudio: true } : {}),
};

export const settingsHandlers = [
  ...(offersUpgrade
    ? [
        // Ordinary mock mode passes unhandled requests on to a running backend,
        // which must not get an upgrade to this made-up release.
        http.post("/api/system/upgrade", () =>
          HttpResponse.json({ error: "not_available_in_mock_mode" }, { status: 503 }),
        ),
        http.get("/api/system/upgrade/check", () =>
          HttpResponse.json({
            current: { version: "1.4.0", sha: "abc1234" },
            latest: { version: upgradeTarget },
            upgradeAvailable: true,
          } satisfies UpgradeCheck),
        ),
        http.get("/api/system/release-notes", () => HttpResponse.json(upgradeNotes)),
      ]
    : []),
  http.get("/api/apps/system/settings", () => HttpResponse.json(recapSettings)),
  http.put("/api/apps/system/settings", async ({ request }) => {
    recapSettings = (await request.json()) as RecapSettings;
    return HttpResponse.json(recapSettings);
  }),
  http.get("/api/devices/list", () =>
    HttpResponse.json({ devices: pickerDevices } satisfies DeviceList),
  ),
  http.get("/api/devices/:deviceId/files", async ({ params, request }) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (params.deviceId === "linux") {
      return HttpResponse.json({ error: "upgrade_required" }, { status: 409 });
    }
    if (params.deviceId !== "mac") {
      return HttpResponse.json({ error: "offline" }, { status: 503 });
    }
    const query = new URL(request.url).searchParams;
    const folder = macFiles(query.get("path"), query.get("includeHidden") === "1");
    return folder
      ? HttpResponse.json(folder)
      : HttpResponse.json({ error: "not_found" }, { status: 404 });
  }),
  // Adds the folder until the mock reloads.
  http.post("/api/devices/:deviceId/folders", async ({ params, request }) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (params.deviceId !== "mac") {
      return HttpResponse.json({ error: "offline" }, { status: 503 });
    }
    const { parent, name } = (await request.json()) as DeviceFolderCreate;
    const siblings = macFolders[parent] ?? (parent.startsWith(`${macHome}/`) ? [] : null);
    if (!siblings) return HttpResponse.json({ error: "not_found" }, { status: 404 });
    if (siblings.includes(name)) {
      return HttpResponse.json({ error: "already_exists" }, { status: 409 });
    }
    macFolders[parent] = [...siblings, name].sort((a, b) => a.localeCompare(b));
    const path = `${parent === "/" ? "" : parent}/${name}`;
    return HttpResponse.json({ path } satisfies DeviceFolderCreated, { status: 201 });
  }),
  http.post("/api/devices/start", () => new HttpResponse(null, { status: 204 })),
  http.get("/api/devices/last", () =>
    HttpResponse.json({ devices: statusDevices } satisfies LastDevices),
  ),
  http.get("/api/devices", () =>
    HttpResponse.json({
      connection: "online",
      devices: statusDevices,
    } satisfies DevicesStatus),
  ),
  http.patch("/api/devices/:deviceId", async ({ params, request }) => {
    const device = statusDevices.find((item) => item.id === params.deviceId);
    if (!device) return HttpResponse.json({ error: "device_not_found" }, { status: 404 });
    const { name } = (await request.json()) as { name?: unknown };
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed || trimmed.length > 80)
      return HttpResponse.json({ error: "invalid_device_name" }, { status: 400 });
    device.name = trimmed;
    return new HttpResponse(null, { status: 204 });
  }),
  http.delete("/api/devices/:deviceId", ({ params }) => {
    const index = statusDevices.findIndex((item) => item.id === params.deviceId);
    if (index < 0) return HttpResponse.json({ error: "device_not_found" }, { status: 404 });
    statusDevices.splice(index, 1);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get("/api/build-info", () =>
    HttpResponse.json({
      version: "1.4.0",
      sha: "abc1234",
      builtAt: fromNow(-2 * DAY),
      upgradedSinceLastBoot: true,
      previousVersion: "1.3.2",
    }),
  ),
  // Mock mode has no voice conversation socket either.
  http.get("/api/voice-conversation", () =>
    HttpResponse.json({ available: offersVoice } satisfies VoiceConversationInfo),
  ),
  http.get("/api/voice-conversation/settings", () =>
    HttpResponse.json({ voice: VOICE_CONVERSATION_VOICES[0].id, speed: 1 }),
  ),
  http.get("/api/voice-input/terms", () => HttpResponse.json({ send: true, exists: true })),
  // Mock mode has no dictation socket, so it reports no transcription provider.
  http.get("/api/voice-input", () =>
    HttpResponse.json({
      available: offersVoice,
      place:
        offersVoice && !voiceSignedOut ? { provider: "Soniox", host: "stt-rt.soniox.com" } : null,
      ...(voiceSignedOut ? { placeUnknown: "rome-cloud-signed-out" as const } : {}),
    } satisfies VoiceInputInfo),
  ),
  http.get("/api/integrations/relay", () => {
    const now = Date.now();
    return HttpResponse.json({
      relay: {
        configured: true,
        drainUrl: "wss://relay.romeos.dev/c/mock-mailbox",
        depositUrl: "https://relay.romeos.dev/h/mock-mailbox",
        targetApp: "connector",
        backlog: 0,
        state: "connected",
        nextAttemptAt: null,
        failure: { seq: 418, status: 401, error: null },
        ownerFailures: [
          {
            owner: "slack_app",
            rejected: 3,
            failed: 0,
            last: { seq: 418, status: 401, error: null, at: now - 4 * 60_000 },
          },
          {
            owner: "apps/code-review",
            rejected: 0,
            failed: 2,
            last: { seq: 402, status: 500, error: null, at: now - 2 * 3_600_000 },
          },
          {
            owner: null,
            rejected: 1,
            failed: 1,
            last: { seq: 377, status: null, error: "timed out", at: now - 26 * 3_600_000 },
          },
        ],
      },
    });
  }),
  http.get("/api/computer-use", () =>
    HttpResponse.json({
      daemon: { status: "running", version: "1.8.8" },
      checkedAt: new Date().toISOString(),
      connections: [
        {
          id: "rome-browser",
          name: "Rome browser",
          cli: "opencli",
          status: "connected",
          version: "1.0.24",
          lastSeenAt: fromNow(-10_000),
        },
        {
          id: "mac-browser",
          name: "Mac Chrome",
          cli: "opencli",
          status: "disconnected",
          version: "1.0.24",
          lastSeenAt: disconnectedBrowserLastSeen,
        },
      ],
    } satisfies ComputerUseStatus),
  ),
  http.get("/api/ai-tools/status", async () => {
    if (aiToolsMockState.status === "slow") await delay("infinite");
    if (aiToolsMockState.status === "fails") {
      return HttpResponse.json({ error: "Status unavailable" }, { status: 500 });
    }
    return HttpResponse.json({
      ...aiToolStatus,
      anthropicCompatible: configuredAnthropic,
      defaultProvider: defaultProviderState(),
    });
  }),
  // A refresh reads the accounts again. The pause shows its pending state.
  http.post("/api/ai-tools/refresh", async () => {
    await delay(1500);
    for (const status of Object.values(aiToolStatus)) {
      if (status.usage) status.usage = { ...status.usage, checkedAt: fromNow(0) };
    }
    return HttpResponse.json({
      claude: aiToolStatus.claude,
      codex: aiToolStatus.codex,
    });
  }),
  http.get("/api/ai-tools/default", () =>
    HttpResponse.json({ defaultProvider: defaultProviderState() }),
  ),
  http.put("/api/ai-tools/default", async ({ request }) => {
    const body = (await request.json()) as {
      provider: DefaultModelProvider;
      moveExisting?: boolean;
    };
    if (!defaultProviderState().signedIn[body.provider]) {
      return HttpResponse.json({ error: "Not signed in" }, { status: 409 });
    }
    defaultProvider = body.provider;
    defaultNote = undefined;
    return HttpResponse.json({ defaultProvider: defaultProviderState() });
  }),
  http.delete("/api/ai-tools/default/note", () => {
    defaultNote = undefined;
    return HttpResponse.json({ defaultProvider: defaultProviderState() });
  }),
  http.get("/api/ai-tools/provider-outages", () => HttpResponse.json({ outages })),
  http.get("/api/ai-tools/rome-credits", () =>
    HttpResponse.json({ credits: romeCredits } satisfies RomeCreditsResponse),
  ),
  http.get("/api/ai-tools/anthropic-compatible-providers", () =>
    HttpResponse.json({ providers: anthropicProviders, configured: configuredAnthropic }),
  ),
  http.put("/api/ai-tools/anthropic-compatible-credentials", async ({ request }) => {
    const body = (await request.json()) as { provider: string; apiKey?: string; env?: unknown };
    const preset = anthropicProviders.find((provider) => provider.id === body.provider);
    // The real route rejects an unknown provider and a preset with no key. A
    // mock that stored either would report a configuration production refuses.
    if (!preset) {
      return HttpResponse.json({ error: `Unknown provider: ${body.provider}` }, { status: 400 });
    }
    if (preset.kind === "preset" && !body.apiKey?.trim()) {
      return HttpResponse.json({ error: "apiKey is required" }, { status: 400 });
    }
    // The custom branch carries an env block instead of a key, and its rules are
    // specific enough (allowed names, size caps, exactly one auth key, a valid
    // base URL) that restating them here would be a second implementation to
    // drift. Same validator the route runs.
    let customEnv: Record<string, string> | undefined;
    if (preset.kind === "custom") {
      const validated = validateCustomAnthropicEnv(body.env);
      if (!validated.ok) return HttpResponse.json({ error: validated.error }, { status: 400 });
      customEnv = validated.env;
    }
    configuredAnthropic = {
      // `preset.id`, not the raw body: the request's provider is an unvalidated
      // string until the catalog lookup above vouches for it.
      provider: preset.id,
      providerName: preset.name,
      hasApiKey: Boolean(body.apiKey?.trim()) || customEnv !== undefined,
      updatedAt: new Date().toISOString(),
      ...(customEnv ? { env: customEnv } : {}),
    };
    return HttpResponse.json({ configured: configuredAnthropic });
  }),
  http.delete("/api/ai-tools/anthropic-compatible-credentials", () => {
    configuredAnthropic = null;
    return HttpResponse.json({ configured: null });
  }),
  // Logout is the one AI-tool write that is non-interactive; the login flows are
  // device/browser round-trips with no fixture equivalent, so they stay unhandled
  // and their modals surface their own failure.
  http.post("/api/ai-tools/:provider/logout", ({ params }) => {
    const provider = String(params.provider);
    const status = aiToolStatus[provider];
    if (!status) return HttpResponse.json({ error: "Unknown provider" }, { status: 404 });
    aiToolStatus[provider] = { loggedIn: false };
    return HttpResponse.json({ ok: true });
  }),
  http.get("/api/public-access", () => HttpResponse.json(publicAccess.config)),
  http.put("/api/public-access", async ({ request }) => {
    publicAccess.config = (await request.json()) as PublicAccessConfig;
    return HttpResponse.json(publicAccess.config);
  }),
  http.get("/api/dashboard-access", () => HttpResponse.json(dashboardAccess)),
  http.put("/api/dashboard-access", async ({ request }) => {
    const body = (await request.json()) as { cloudEmailAccess: string[] };
    const limitError = checkDashboardAccessLimits(body.cloudEmailAccess);
    if (limitError) {
      return HttpResponse.json(
        {
          error: limitError,
          limit:
            limitError === "too_many_emails"
              ? DASHBOARD_ACCESS_MAX_EMAILS
              : DASHBOARD_ACCESS_MAX_EMAIL_LENGTH,
        },
        { status: 400 },
      );
    }
    dashboardAccess.cloudEmailAccess = body.cloudEmailAccess;
    return HttpResponse.json(dashboardAccess);
  }),
  // An email to an address on example.com is sent; any other address fails, so
  // the mock shows both endings of an invite.
  http.post("/api/team/invites", async ({ request }) => {
    const body = (await request.json().catch(() => ({}))) as { email?: string };
    const email = body.email?.trim().toLowerCase() || null;
    const sent = email !== null && email.endsWith("@example.com");
    const invite = mockInvite(sent ? email : null, sent ? null : email);
    dashboardAccess.invites.push(invite);
    const result: TeamInviteResult = {
      invite,
      url: null,
      ...(email ? { email: sent ? "sent" : "failed" } : {}),
    };
    return HttpResponse.json(result, { status: 201 });
  }),
  http.post("/api/team/invites/:id/resend", ({ params }) => {
    const invite = dashboardAccess.invites.find((entry) => entry.id === params.id);
    const to = invite?.undeliveredTo ?? invite?.sentTo;
    if (!invite || !to) return HttpResponse.json({ error: "not_found" }, { status: 404 });
    // A retry gets through, so the mock shows the row turn back to sent.
    invite.sentTo = to;
    invite.undeliveredTo = null;
    return HttpResponse.json({ invite, url: null, email: "sent" } satisfies TeamInviteResult);
  }),
  http.delete("/api/team/members/:email", ({ params }) => {
    const email = decodeURIComponent(String(params.email));
    dashboardAccess.cloudEmailAccess = dashboardAccess.cloudEmailAccess.filter((e) => e !== email);
    dashboardAccess.joined = dashboardAccess.joined.filter((e) => e !== email);
    dashboardAccess.invites = [];
    return HttpResponse.json({ ok: true });
  }),
  http.delete("/api/team/invites/:id", ({ params }) => {
    const before = dashboardAccess.invites.length;
    dashboardAccess.invites = dashboardAccess.invites.filter((entry) => entry.id !== params.id);
    return dashboardAccess.invites.length < before
      ? HttpResponse.json({ ok: true })
      : HttpResponse.json({ error: "not_found" }, { status: 404 });
  }),
  http.get("/api/auth/visitor/invites/:token", ({ params }) =>
    dashboardAccess.invites.some((entry) => entry.path === `/join/${String(params.token)}`)
      ? HttpResponse.json({ inviter: "Ray", expiresAt: fromNow(6 * DAY) })
      : HttpResponse.json({ error: "invite_invalid" }, { status: 404 }),
  ),
  http.get("/api/favors/balance", () => HttpResponse.json(favorBalance)),
  // The envelopes carry the cursors the real routes return, even though the
  // Favors tab reads only `requests` and `entries` — a fixture that drops them
  // would understate the contract for the next reader of this surface.
  http.get("/api/favors/action-requests", () =>
    HttpResponse.json({
      requests: favorActionRequests,
      nextCursor: "",
    } satisfies FavorActionRequestSyncPage),
  ),
  http.get("/api/favors/ledger", () =>
    HttpResponse.json({ entries: favorLedger, nextCursor: null } satisfies FavorLedgerPage),
  ),
  // GET only: the recharge POST starts a payment redirect, a third-party
  // round-trip with no fixture equivalent, so it stays unhandled like the
  // AI-tool login flows.
  http.get("/api/favors/recharge", () =>
    // `?packs=none` configures no recharge packs.
    HttpResponse.json({
      packs: mockQuery.get("packs") === "none" ? [] : favorPacks,
    } satisfies FavorRechargePackList),
  ),
];
