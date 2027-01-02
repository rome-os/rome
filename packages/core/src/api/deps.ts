import type { ConnectionApi } from "../apps/platform-requests.js";
import type { AgentNameEvents } from "../app-host/agent-name-action.js";
import type { AddedServices } from "../connections/added-services.js";
import type { Connections } from "../connections/connection-layer/connections.js";
import type { ConnectOrigins } from "../connections/connect-origins.js";
import type { ConnectionIntros } from "../concierge/connection-intros.js";
import type { CommitCredit } from "../commit-credit/wiring.js";
import type { ChatProviders } from "../webchat/chat-providers.js";
import type { NextModel } from "../webchat/next-model.js";
import type { LiveSource } from "../voice-conversation/live/source.js";
import type { VoiceInputSource } from "../voice-input/index.js";
import type { SpeakerSource } from "../voice-output/speaker-source.js";
import type { OverSpeechJudge } from "../voice-conversation/over-speech.js";
import type { SpeakingChanges } from "../voice-output/speaking-settings.js";
import type { PersonalDataRepository } from "../personal-data/repository.js";
import type { DescribedDevices } from "../device-abilities/described-devices.js";
import type { Devices } from "../devices/devices.js";
import type { SessionOpeningFor } from "../core/session-opening.js";
import type { LoginUsageSink, TranscriptionUsageSink } from "../usage/recorder.js";
import type { CloudProfileService } from "../instance/cloud-profile.js";
import type { RomeNodeService } from "../desktops/rome-node-service.js";
import type { ActionEngine } from "../apps/actions/engine.js";
import type { ConciergeService } from "../concierge/service.js";
import type { ActionLoader } from "../apps/actions/loader.js";
import type { DrizzleDb } from "../db/index.js";
import type { GithubAppInstall } from "../connections/github-app/install.js";
import type { GithubFormerUrls } from "../connections/github/former-urls.js";
import type { NotionPages } from "../connections/notion/pages.js";
import type { ConnectionSource } from "./connection-source.js";
import type { Person } from "../identity/identity.js";
import type {
  Channels,
  PlatformOfChannel,
  RecordedOn,
} from "../chats/connected-accounts/connected-account.js";
import type { PlatformSend } from "../chats/send.js";
import type { SendRecording } from "../connections/send.js";
import type { ChatRepository } from "../chats/storage/chat-repository.js";
import type { MessageRepository as ChatLines } from "../chats/storage/message-repository.js";
import type { ChannelRecordsRepository, SendersOn } from "../db/repositories/channel-records.js";
import type { AccountNames } from "../chats/accounts/account-names.js";
import type { ExternalAgents } from "../chats/accounts/agents-accounts.js";
import type { WebChatRepository } from "../webchat/repository.js";
import type { WebhookInvocationsRepository } from "../apps/repositories/webhook-invocations.js";
import type { ApprovalsRepository } from "../apps/repositories/approvals.js";
import type { ApprovalHandler } from "../apps/actions/approval-handler.js";
import type { MainBackendTurnRunner } from "../app-host/backend-turn.js";
import type { CreateRoutineDeps } from "../routines/create.js";
import type { RoutineEngine } from "../routines/engine.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import type { ArtifactLoadFailureSource } from "../apps/artifact-load-failure-reporter.js";
import type { AppCatalog } from "../apps/catalog.js";
import type { OgImageStore } from "../apps/og/store.js";
import type { AppManager } from "../apps/manager.js";
import type { RomeCloudListingClient } from "../apps/rome-cloud-listing-client.js";
import type { AppStoreReader } from "../apps/store-service.js";
import type { ActionRegistryImpl } from "../apps/actions/registry.js";
import type { Agent, AgentCatalog } from "../agent/index.js";
import type { AgentLoader } from "../app-host/agent-loader.js";
import type { SkillCatalog, SubagentCalls } from "../agent/index.js";
import type { FeedbackRelay } from "../instance/feedback-client.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { AppKeysRepository } from "../apps/repositories/app-keys.js";
import type { AppKeyInjector } from "../apps/app-keys/injector.js";
import type { SentinelLogRepository } from "../db/repositories/sentinel-log.js";
import type { ActionExecutionsRepository } from "../apps/repositories/action-executions.js";
import type { SessionRepository, TurnTierRecords } from "../agent/index.js";
import type { Sessions } from "../agent/index.js";
import type { AgentTurnStreamRegistry } from "../core/agent-turn-stream-registry.js";
import type { Action } from "@rome-os/app-runtime";
import type { Hono } from "hono";
import type {
  ClaudeLogins,
  CodexLogins,
  DefaultProviders,
  ModelAccount,
  ModelAccounts,
} from "../agent/index.js";
import type { ProviderFailures } from "../webchat/provider-failures.js";
import type { Permissions } from "../access/permissions.js";
import type { DashboardAccessState } from "../access/dashboard-access-state.js";
import type { DashboardAccessStore } from "../access/dashboard-access-store.js";
import type { VisitorAllowListSync } from "../access/visitor-allowlist-sync.js";
import type { TeamInviteDelivery } from "../access/team-invites.js";
import type { PhoneWatching } from "../lib/phone-watching.js";
import type { DashboardActivity } from "../lib/dashboard-activity.js";
import type { RelayDrainer } from "../relay/drainer.js";
import type { MailboxClaimed } from "../relay/settings.js";
import type { BootVersionReport } from "../instance/boot-version-report.js";
import type { ReleaseNotes } from "../instance/system-upgrade/release-notes.js";
import type { SystemUpgradeService } from "../instance/system-upgrade/service.js";
import type {
  AppRuntimeRepositories,
  ChatSettingsControl,
  ChatSettingsPage,
  ChannelsService,
  ListChatSettingsInput,
} from "@rome-os/app-runtime";
import type { FavorService } from "../favors/index.js";
import type { Act, ConnectionRegistry, SetupManager } from "../connections/index.js";
import type { Messaging } from "../connections/messaging/messaging.js";
import type { AgentRunnerInterface } from "../core/types.js";
import type { ConversationTitleGenerator } from "../core/conversation-title.js";
import type { ComputerUseService } from "../desktops/computer-use.js";
import type { KindMount } from "../connections/kind-mount.js";
import type { LinkPreviews } from "../link-previews/index.js";
import type { AppConnectionsContextFactory } from "../apps/app-connections-port.js";

export interface ApiConfig {
  port: number;
  host: string;
  webhookApiKey?: string;
  /** Absolute path to the built SPA (Vite `dist/`). When set, the server
   * serves the SPA shell for non-API routes — needed for loopback callers
   * inside the container (`localhost:4141/dashboard`, headless browsers,
   * etc.) and also handles public traffic that arrives via Caddy. */
  webRoot?: string;
}

/**
 * Every field is required: the daemon (`src/index.ts`, the sole production
 * caller of `startApi`) unconditionally constructs all of them. Tests supply
 * the full set via `buildTestDeps()` in `src/test/helpers.ts`. The one
 * exception is `appsRoot`, a genuine config override rather than a service.
 */
export interface ApiDeps {
  /** The connected accounts and their tools. */
  connections?: Pick<Connections, "services" | "callTool">;
  agentNameEvents?: AgentNameEvents;
  /** The Concierge feature. Absent ⇒ its routes answer 404. */
  concierge?: ConciergeService;
  /** Where each connect started: who pressed Connect, and in which chat. */
  connectOrigins?: ConnectOrigins;
  /** What Rome posts once an account is connected. */
  connectionIntros?: ConnectionIntros;
  /** The channels this Rome has, by name. */
  channelsService: ChannelsService;
  chatSettings: DashboardChatSettings;
  /** The spaces of Rome's own accounts, and in which of them it listens. */
  messaging: Pick<Messaging, "spaces" | "setListening">;
  actionEngine: ActionEngine;
  actionLoader: Pick<ActionLoader, "get" | "getRegistryLoadFailures">;
  db: DrizzleDb;
  /** The guardian's person in Identity, as Access names them, or null while
   *  Rome has no guardian. */
  guardianPerson: () => Promise<Person | null>;
  /** Every channel Rome reads, each carrying its address book and what was said
   *  on it. WhatsApp and LinkedIn reach the API only through here — no route
   *  reads either store directly. */
  channels: Channels;
  /** The platform a channel's accounts live on, for a row that still names a
   *  channel, such as a message store's. */
  platformOfChannel: PlatformOfChannel;
  /** Every channel recorded on a platform, released ones included: where a
   *  history told to a disconnected account is still stored. */
  recordedOn: RecordedOn;
  /** The channels of Rome's accounts on a platform a send may go out from. */
  sendersOn: SendersOn;
  /** Rome's own account on a channel, which a send names as `from`. */
  accountOf: ChannelRecordsRepository["accountOf"];
  /** What each platform calls an account, over every address book Rome mirrors
   *  and the names senders put on their own messages — the display name a
   *  person or account serializer puts on the wire. */
  accountNames: AccountNames;
  /** The agents Rome Cloud lists for this Rome. Each is an assistant with one
   *  chat (docs/domains/chats.md#assistant), and the dashboard shows all but
   *  other Romes. */
  assistants: ExternalAgents;
  webchatRepo: WebChatRepository;
  /** Voids every account code in a person's text before a dashboard chat
   *  records it or hands it to an agent. No database read for a text with
   *  none. */
  voidAccountCodesIn: (text: string) => Promise<void>;
  /** Where a send into a place is said and put on record in Chats. */
  recording: SendRecording;
  /** The platforms Rome serves itself, each with its side of a send. The
   *  dashboard's takes no sends here: only Concierge's send reaches it. */
  ownPlatforms: ReadonlyMap<string, PlatformSend>;
  /** The chats Rome takes part in, by their adapter's keys. */
  chats: Pick<ChatRepository, "byKey">;
  /** What was said in each chat, as Chats records it. */
  messages: Pick<ChatLines, "read">;
  webhookInvocationsRepo: WebhookInvocationsRepository;
  approvalsRepo: ApprovalsRepository;
  approvalHandler: ApprovalHandler;
  /** Main-process backend-turn orchestrator. The webchat runtime it
   * needs for SSE delivery is bound inside `buildApp` once `createWebchatRuntime`
   * has produced it. */
  backendTurnRunner: MainBackendTurnRunner;
  routineEngine: RoutineEngine;
  eventAccountFor?: CreateRoutineDeps["eventAccountFor"];
  serviceEvents?: CreateRoutineDeps["serviceEvents"];
  routinesRepo: RoutinesRepository;
  routineRunsRepo: RoutineRunsRepository;
  /** The personal-data store the guardian's devices push to. */
  personalData: PersonalDataRepository;
  /** The guardian's phones and computers. */
  devices: Devices;
  /** The last list of them that was read, for a page that must not wait. */
  describedDevices: Pick<DescribedDevices, "last" | "read">;
  /** AppCatalog — sole read surface for app artifacts. */
  appCatalog: AppCatalog;
  /** The agents under every name they have had, for reading names stored before ids were canonical. */
  agentsByName: () => ReadonlyMap<string, Agent>;
  /** Social card PNGs rendered by apps/og/subscriber.ts. */
  ogImageStore: OgImageStore;
  /** AppManager — sole writer for install/uninstall/setEnabled. */
  appManager: AppManager;
  romeCloudListings: RomeCloudListingClient;
  /** Rome App Store read surface used by the dashboard and agent-facing actions. */
  appStore: AppStoreReader;
  actionRegistry: ActionRegistryImpl;
  /** Each feature's routes and actions, built once by the wiring. A feature
   *  left out of the list is left out of Rome. */
  features?: readonly Feature[];
  agentLoader: AgentCatalog & Pick<AgentLoader, "getRegistryLoadFailures">;
  /** Live skill catalog — read by `GET /api/skills` for the Skills app and
   * the chat composer's slash-command autocomplete. `getRegistryLoadFailures`
   * surfaces app-owned skills that were declared but failed to load, so the
   * Skills app can show an author *why* a skill is missing. */
  skillCatalog: SkillCatalog & ArtifactLoadFailureSource;
  /** Override for `~/.rome/<profile>/apps/` (tests inject tmpdir). */
  appsRoot?: string;
  settingsRepo: SettingsRepository;
  feedback: FeedbackRelay;
  /** Rome Node itself, for Settings › Devices. */
  romeNode: RomeNodeService;
  /** Starts what needs a linked instance: node caller, relay mailbox, favor sync. Never rejects. */
  provisionAfterLink?: () => Promise<void>;
  /** The guardian's Rome Cloud account, whose signup survey a first sign-in reads. */
  cloudProfile?: CloudProfileService;
  /** Connects the Rome Cloud email inbox unless an email connection exists.
   *  Never rejects. */
  autoConnectEmail?: () => Promise<void>;
  computerUse: Pick<ComputerUseService, "getStatus">;
  /** The kinds of connection the wiring mounts. A kind left out of the list
   *  is left out of Rome. */
  connectionKinds: readonly Pick<KindMount, "routes" | "installations">[];
  appKeysRepo: AppKeysRepository;
  appKeyInjector: AppKeyInjector;
  /** Makes an app-keys environment change reach already-running app code:
   * salts the module-import cache, recycles warm action workers, and reloads
   * the hook chains. See `refreshAppRuntimeEnv` in `src/index.ts`. */
  refreshAppRuntime: () => Promise<void>;
  appRuntimeRepositories: AppRuntimeRepositories;
  appConnections?: AppConnectionsContextFactory;
  sentinelLogRepo: SentinelLogRepository;
  actionExecutionsRepo: ActionExecutionsRepository;
  sessionRepository: SessionRepository;
  agentSessionManager: Sessions;
  /** What a route states for a session it opens. */
  sessionOpeningFor: SessionOpeningFor;
  /** Lightweight, tool-free small-model request used to name a new chat. */
  conversationTitleGenerator: ConversationTitleGenerator;
  /** Live agent runner used by API-owned background turns such as explicit
   * turn-feedback processing. */
  agentRunner: AgentRunnerInterface;
  subagentCalls: SubagentCalls;
  agentTurnStreamRegistry: AgentTurnStreamRegistry;
  /** Whether a run can use each model provider now, from the accounts' own reports. */
  modelAccounts: ModelAccounts;
  /** The guardian's Codex account, served by the shared app-server. */
  codexAccountService: ModelAccount & CodexLogins;
  /** The guardian's Claude account, read from the Claude CLI and Rome's stored credentials. */
  claudeAccount: ModelAccount & ClaudeLogins;
  /** The default provider. Absent, AI Tools offers no default. */
  defaultProviders?: DefaultProviders;
  /** The model a chat's next turn runs, and a new chat's. Absent, the model menu names none. */
  nextModel?: NextModel;
  geminiPilot?: {
    status(): { connected: boolean; pending: boolean; revision?: string; cleanupOnly?: boolean };
    refresh(): Promise<void>;
    admit(chatId: string, revision: string | undefined): boolean;
    permit(chatId: string): object | undefined;
    start(): Promise<{ url: string; attemptId: string } | undefined>;
    cancel(id: string): boolean;
    connect(input: unknown, id: string): Promise<boolean>;
    disconnect(revision: string | undefined): Promise<void>;
  };
  /** What a chat shows when its provider cannot run, and the actions on it. */
  providerFailures?: ProviderFailures;
  /**
   * The tier each turn ran at (docs/design/access.md). A send or a backend
   * turn the resolver refused before its turn started records its tier here
   * under the id its card names, so a retry runs at that tier.
   */
  turnTiers?: TurnTierRecords;
  /**
   * How many chats follow the default, for the default-change dialog; which
   * conversations are held on a provider; and a chat's "Back to default".
   */
  chatProviders?: Pick<
    ChatProviders,
    "followingCount" | "heldProvider" | "follow" | "release" | "pick"
  >;
  /** Rome credits can be spent now: linked, enabled and with a balance. */
  romeCreditsUsable?: () => boolean;
  /** Codex's loopback route to Rome credits, built by the composition root. */
  romeCreditsProxy: Hono;
  /**
   * In-memory snapshot of app access policy, read by `/api/auth/verify` on
   * every proxied request. Kept in sync by the `/api/public-access` PUT handler.
   */
  permissions: Permissions;
  /**
   * In-memory snapshot of shared dashboard access policy, read by
   * `/api/auth/verify` on every proxied request. Kept in sync by
   * `/api/dashboard-access`.
   */
  dashboardAccessState: DashboardAccessState;
  /** The stored dashboard allow-list and the revision Rome Cloud orders it by. */
  dashboardAccessStore: DashboardAccessStore;
  /** Sends each saved dashboard allow-list to Rome Cloud in the background. */
  visitorAllowListSync: VisitorAllowListSync;
  /** Emails invite links from this Rome's own mailbox and tells the guardian
   *  who joined. Absent, invites can only be copied. */
  teamInviteDelivery?: TeamInviteDelivery;
  /** The GitHub row of Settings → Team, where a member shows which GitHub
   *  account the commits Rome makes for them name. Absent, there is none. */
  teamGitHubRoutes?: Hono;
  /** The chat card that asks a member before a commit of theirs, which the
   *  widget route answers, and through which Rome's API it answers one for a
   *  member back from GitHub. Absent, its Link GitHub points to Settings. */
  commitCreditCard?: Pick<CommitCredit, "card" | "answerCardsThrough">;
  /** The chats the guardian's phone app holds open on the live-events socket. */
  phoneWatching?: PhoneWatching;
  liveVoice?: LiveSource;
  /** Where each listening session's speech becomes text, as Rome Cloud grants it. */
  voiceInput?: VoiceInputSource;
  /** Where voice conversation mode's speaking sessions come from. Only a conversation opens one. */
  speaker?: SpeakerSource;
  /** Opens a judge, for one voice conversation, of what words said over Rome's reply mean. */
  overSpeechJudges?: () => OverSpeechJudge;
  /** Tells voice conversations in progress that Settings or the agent picked another voice or speed. */
  speakingChanges?: SpeakingChanges;
  /** Whether the guardian is at a web dashboard, from its signals on the live-events socket. */
  dashboardActivity?: DashboardActivity;
  /** Webhook relay drainer — present so the Integrations settings route can
   * hot-reload the live connection when the guardian edits relay credentials. */
  relayDrainer: RelayDrainer;
  /** Connections running on the relay mailbox, so a reload keeps draining it for them. */
  mailboxClaims?: MailboxClaimed;
  /** Boot-time comparison of the running release version against the one the
   * previous boot recorded — surfaced via `GET /api/build-info` so the
   * dashboard can show an "upgraded since last boot" notice. */
  bootVersionReport: BootVersionReport;
  /** Rome Cloud-backed favor ledger/request service. */
  favorService: FavorService;
  /** Owns the upgrade consent countdown (UpgradeStatusHub) behind
   * `GET /api/system/upgrade/status/snapshot` and the `/now` `/defer` verbs,
   * and runs the nightly probe + Rome Cloud-relayed cutover. */
  systemUpgradeService: SystemUpgradeService;
  /** Reads what an upgrade changes, behind `GET /api/system/release-notes`. */
  releaseNotes: ReleaseNotes;
  /** Whether the guardian signs in through Rome Cloud, computed on each call by
   * `resolveCloudAuthEnabled`. */
  isCloudAuthEnabled: () => Promise<boolean>;
  /** Reports each guardian sign-in to Rome Cloud as a usage event. */
  loginUsage: LoginUsageSink;
  /** Reports each listening session on a Rome Cloud transcription session. */
  transcriptionUsage?: TranscriptionUsageSink;
  /** The REST API of each Discord bot the guardian brought, by its connection's id. */
  discordApis?: ReadonlyMap<string, ConnectionApi>;
  /** Use-side registry. Present but with zero registered services in
   *  this phase — later phases register real integrations and route through it. */
  connectionRegistry?: ConnectionRegistry;
  /** Grant-setup sessions. In-memory, created alongside the
   *  registry; drives the generic setup routes. Present only when the
   *  registry is. */
  setupManager?: SetupManager;
  /** Services the person adds by their address. Absent, none can be added. */
  addedServices?: Pick<AddedServices, "prepare" | "newAddress">;
  /** Where to install Rome's GitHub App and how many installations a
   *  working `github_app` connection reaches, shown on its view. */
  githubAppInstall?: (connectionId: string | null) => Promise<GithubAppInstall>;
  /** Takes GitHub's deliveries to this Rome's public address. */
  githubFormerUrls?: Pick<GithubFormerUrls, "receive">;
  /** The pages shared with a working Notion connection, shown on its view
   *  in Settings. Agents read Notion themselves, so only the dashboard's
   *  list is given it. */
  notionPages?: (connection: { id: string }) => Promise<NotionPages | null>;
  /** The card for a link in a chat, shown while the pointer rests on it. */
  linkPreviews?: LinkPreviews;
  /** Connections kept outside Connections, such as Composio's, listed
   *  beside Rome's own kinds. */
  connectionSources?: readonly ConnectionSource[];
}

export interface ApiHandle {
  port: number;
  hasActiveTurns(sessionId?: string): boolean;
  close(): Promise<void>;
}

/** A feature's two interfaces: routes for the dashboard and apps, actions for agents. */
export interface Feature {
  routes: Hono;
  actions: readonly Action[];
}

/** The chat settings as the dashboard reads them: an app's, and a list that
 *  can keep only the chats a guardian set a value on. */
export interface DashboardChatSettings extends Omit<ChatSettingsControl, "list"> {
  list(input: ListChatSettingsInput & { changed?: boolean }): Promise<ChatSettingsPage>;
}
