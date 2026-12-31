import { googlePlanCli } from "./core/google-plan-cli.js";
import { createGeminiPilot } from "./core/gemini-pilot.js";
import { Effect } from "effect";
import { prepareConciergeBriefs } from "./concierge/brief-install.js";
import { collectBriefCalendar } from "./concierge/brief-calendar.js";
import { ConciergeBriefsRepository } from "./db/repositories/concierge-briefs.js";
import { continueInterruptedTurns } from "./webchat/restart-continuation.js";
import { joinHeaders, STICKY_HEADERS } from "./core/sticky-headers.js";
import {
  notConnectedServices,
  readConnectionsHeader,
  registryServices,
} from "./core/connections-header.js";
import { canStartConnecting, offersKind } from "./api/offered-kinds.js";
import { kindOffered } from "./api/kinds-on-trial.js";
import { installedAppsBlock } from "./core/installed-apps.js";
import { createRenewalHandoffs } from "./core/renewal-handoffs.js";
import { conciergeOpenTasks } from "./concierge/open-tasks.js";
import {
  startUsageLimitContinuation,
  usageLimitContinuationTakes,
} from "./webchat/usage-limit-continuation.js";
import { chatSessionKey, webchatSessionKey } from "./core/agent-session-key.js";
import { createChatProviders, type ChatProviders } from "./webchat/chat-providers.js";
import { createNextModel } from "./webchat/next-model.js";
import { createProviderFailures } from "./webchat/provider-failures.js";
import { ChatSessionSettings } from "./webchat/chat-session-settings.js";
import { AgentRecordedSessions } from "./sessions/agent-recorded-sessions.js";
import { SessionRecords } from "./sessions/session-records.js";
import { romeToolPorts } from "./core/rome-tool-ports.js";
import { createRomeNodeService } from "./desktops/rome-node-service.js";
import type { Admission, MessageEntry } from "./chats/connected-accounts/admission.js";
import {
  accountCodeAdmission,
  accountCodeReadBack,
  accountCodesVoidedIn,
} from "./chats/connected-accounts/account-code-admission.js";
import { accountCodeContext } from "./identity/application/account-codes.js";
import { botsOfPersons } from "./identity/bots-of-persons.js";
import { createIdentity } from "./identity/identity.js";
import { ownAgentAccount } from "./access/application/own-agent-account.js";
import { TraceArchivesRepository } from "./db/repositories/trace-archives.js";
import { TraceArchiver } from "./webchat/trace-archive.js";
import { TraceArchiveStorage } from "./webchat/trace-archive-storage.js";
import { ChatOutputsRepository } from "./chats/outputs/repository.js";
import {
  startTraceArchiveMaintenance,
  vacuumTraceDatabase,
} from "./webchat/trace-archive-maintenance.js";
import { dirname, join } from "node:path";
import { fork } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { loadConfig } from "./config.js";
import { createVoiceInputSource } from "./voice-input/index.js";
import { createRomeCloudSpeechCredentials } from "./voice-output/rome-cloud-speech-credentials.js";
import { createSpeakerSource } from "./voice-output/speaker-source.js";
import { createOverSpeechJudge } from "./voice-conversation/over-speech.js";
import { createAccess } from "./access/access.js";
import { resolveCloudAuthEnabled } from "./access/cloud-auth.js";
import { createLogger } from "./logger.js";
import {
  cloudBearer,
  hydrateInstanceToken,
  instanceCredentialId,
  isInstanceLinked,
  logInstanceIdentityAtBoot,
  seedInstanceTokenFromEnv,
  proveIdentity,
  onInstanceLinked,
} from "./instance/instance-identity.js";
import { startInstanceIdentityHeartbeat } from "./instance/instance-identity-heartbeat.js";
import { FeedbackClient, AGENT_REPORTS_ENABLED_KEY } from "./instance/feedback-client.js";
import { assembleDiagnosticBundle } from "./instance/diagnostics.js";
import { NotifyClient } from "./instance/notify-client.js";
import { CloudProfileClient } from "./instance/cloud-profile.js";
import { getGuardianAuthState, recordResolvedAccount } from "./access/guardian-auth-state.js";
import { guardianAuth } from "./db/schema.js";
import { systemClock } from "./lib/clock.js";
import { provisionRelayMailboxAtBoot } from "./relay/mailbox.js";
import { createRomeCloudAgentsClient } from "./connections/kinds/agents/rome-cloud-agents.js";
import { createNodeCallerProvisioner } from "./desktops/rome-node-provisioning.js";
import {
  getConfiguredInstanceOrigin,
  getInstanceOrigin,
  getRomeCloudOrigin,
} from "./instance/rome-cloud-origin.js";
import { resolveInstanceSlug } from "./instance/runtime.js";
import {
  applyInstanceSlug,
  decideAdoptedSlug,
  INSTANCE_SLUG_SETTING_KEY,
} from "./instance/instance-env.js";
import { UsageOutboxRepository } from "./db/repositories/usage-outbox.js";
import { createUsageAppDirectory } from "./usage/app-directory.js";
import { SKILL_REVIEW_INITIATOR, UsageAttributionResolver } from "./usage/attribution.js";
import { UsageRecorder } from "./usage/recorder.js";
import { credentialFingerprint, UsageReporter, type RomeCloudAccess } from "./usage/reporter.js";
import {
  type CommunityActor,
  currentSessionActor,
  type SessionActor,
  withoutSessionActor,
  sessionOwnerKey,
} from "./access/session-actor.js";
import { type TeamActor, worksForTeam } from "./access/team.js";
import { reportBootVersion, commitBootVersion } from "./instance/boot-version-report.js";
import { getBuildInfo } from "./build-info.js";
import { containerUptimeMs } from "./instance/runtime.js";
import {
  AppActionSchemaCache,
  appActionSchemaCacheScope,
} from "./apps/actions/app-action-schema-cache.js";
import {
  initTelemetry,
  startEventLoopDelayMetric,
  getTracer,
  shutdown as shutdownTelemetry,
  withInboundSpans,
} from "./telemetry.js";
import {
  legacyChatIdChannels,
  legacyChatIdChannelsService,
  legacyChatIdSettings,
  legacyChatIdSettingsChange,
  legacyChatIdStop,
} from "./apps/legacy-chat-id.js";
import type {
  Channel,
  ChannelMessage,
  ChannelsService,
  ChatId,
  ChatStopHandler,
} from "@rome-os/app-runtime";
import { isSendRefused } from "@rome-os/app-runtime";
import { conciergeChatGuard } from "./concierge/automated-input.js";
import { taskChatSendGuard } from "./routines/task-chat-sends.js";
import { describeApp } from "./api/routes/apps.js";
import { resolveAutomatedSender } from "./api/routes/chat-senders.js";
import { actionExecutionContext } from "./apps/actions/context.js";
import {
  CONCIERGE_AGENT_ID,
  isConciergeAgent,
  isConciergeChat,
  isTaskChat,
} from "./webchat/privacy.js";

const log = createLogger("startup");

// Bound on `shutdownTelemetry()` so a degraded OTLP collector (e.g. `rome-obs`
// restarting) can't wedge a crashing process on the BatchLogRecordProcessor's
// default flush timeout. 2s is generous for a same-Docker-network OTLP flush of
// a single ERROR record; anything slower means obs is down and exiting without
// the flush is the right call. Mirrors the worker's flush-on-exit bound.
const FATAL_FLUSH_TIMEOUT_MS = 2_000;

/**
 * Flush the OTLP pipeline (bounded), then hard-exit. Used on the fatal paths
 * (uncaughtException / unhandledRejection / fatal-boot) where we've already
 * logged an ERROR through `createLogger` and must guarantee that record reaches
 * ClickStack before the process dies — without hanging on a slow collector.
 */
async function flushTelemetryThenExit(exitCode: number): Promise<never> {
  try {
    await Promise.race([
      shutdownTelemetry(),
      new Promise<void>((resolve) => setTimeout(resolve, FATAL_FLUSH_TIMEOUT_MS)),
    ]);
  } finally {
    process.exit(exitCode);
  }
}
import { getDb, type DrizzleDb, type DrizzleTx } from "./db/index.js";
import { runMigrations } from "./db/migrate.js";
import { LinkedInStoreRepository } from "./db/repositories/linkedin-store.js";
import { WhatsAppStoreRepository } from "./db/repositories/whatsapp-store.js";
import { LinkedInAccounts } from "./chats/accounts/linkedin.js";
import { WhatsAppAccounts } from "./chats/accounts/whatsapp.js";
import { createAccountNames } from "./chats/accounts/account-names.js";
import { AccountProfiles, refreshingAfter } from "./chats/accounts/account-profiles.js";
import { AccountProfilesRepository } from "./db/repositories/account-profiles.js";
import {
  backfillOwnAccountProfiles,
  rememberOwnAccountProfile,
} from "./chats/accounts/own-account-profiles.js";
import { platformOf } from "@rome/api-types/platform";
import { agentsAccounts, externalAgents } from "./chats/accounts/agents-accounts.js";
import {
  channelList,
  joinLaterChannel,
} from "./chats/connected-accounts/connected-account-list.js";
import { WEBCHAT_CHANNEL, WEBCHAT_SURFACE, webchatChannel } from "./webchat/dashboard-account.js";
import { ownPlatforms } from "./webchat/send.js";
import { claimChannels, recordChannelAccounts } from "./wiring/boot.js";
import { backfillLegacyChats, backfillLegacyChatsIn } from "./db/chats-backfill.js";
import { backfillQuestionCards } from "./webchat/question-card-backfill.js";
import { turnVoiceTermsOnOnce } from "./voice-input/voice-terms.js";
import { backfillDirectMessageOwners } from "./sessions/direct-message-owners.js";
import { accountEntry } from "./access/application/account-entry.js";
import { domainOf, domainOfGrant } from "./connections/platform.js";
import { runningSendersOn } from "./connections/send.js";
import type { MessagingFeature } from "./connections/messaging/adapter.js";
import { UnheardSpaces } from "./connections/messaging/unheard-spaces.js";
import {
  accountAgentResolver,
  byAccount,
  byChannel,
} from "./chats/connected-accounts/account-agents.js";
import { arrivals } from "./chats/connected-accounts/arrivals.js";
import { romeAccounts } from "./chats/connected-accounts/rome-accounts.js";
import {
  type ConnectionPortsDeps,
  recordedChannelOf,
} from "./chats/connected-accounts/connection-ports.js";
import { ChannelRecordsRepository } from "./db/repositories/channel-records.js";
import { ConnectedAccountsRepository } from "./db/repositories/connected-accounts.js";
import { accountEntryPort } from "./wiring/entry.js";
import { repairGuardianName } from "./instance/guardian-profile/index.js";
import { backfillMembers } from "./access/application/backfill-members.js";
import { ownAccountConnected } from "./access/application/own-account-connect.js";
import {
  guardianRenamed,
  guardianWithAccounts,
  logStepFailure,
  memberContext,
} from "./access/application/members.js";
import { accountLinkOf, connectionKindOf } from "./chats/connected-accounts/account-links.js";
import { saidByOwnOtherAccount } from "./chats/connected-accounts/own-accounts-talking.js";
import { recordedCardChannels, sendApprovalCard } from "./apps/actions/approval-card.js";
import { keepApprovalCardsCurrent } from "./webchat/approval-cards.js";
import { createChannelsService, emailConnection } from "./app-host/accounts-service.js";
import { createAgentNames } from "./chats/accounts/agent-names.js";
import { SentinelLogRepository } from "./db/repositories/sentinel-log.js";
import { ApprovalsRepository } from "./apps/repositories/approvals.js";
import { SettingsRepository } from "./db/repositories/settings.js";
import { ComputerUseService } from "./desktops/computer-use.js";
import { AppKeysRepository } from "./apps/repositories/app-keys.js";
import { AppKeyInjector } from "./apps/app-keys/injector.js";
import { PoliciesRepository } from "./db/repositories/policies.js";
import { ActionExecutionsRepository } from "./apps/repositories/action-executions.js";
import { ExecutionJournalRepository } from "./apps/repositories/execution-journal.js";
import { WebhookInvocationsRepository } from "./apps/repositories/webhook-invocations.js";
import {
  readAnswerShape,
  romeSessionTracing,
  createSubagentCalls,
  requireAgent,
  rootSession,
  TurnListeners,
} from "./agent/index.js";
import { AgentLoader } from "./app-host/agent-loader.js";
import { AppTurnHooks, inOneHookChain } from "./app-host/app-turn-hooks.js";
import { AppTurnMiddleware } from "./app-host/app-turn-middleware.js";
import { TurnUsageReporter } from "./app-host/turn-usage-reporter.js";
import { agentsByLegacyName } from "./apps/agents-by-legacy-name.js";
import { ActionRegistryImpl } from "./apps/actions/registry.js";
import { ActionLoader } from "./apps/actions/loader.js";
import { ActionEngine } from "./apps/actions/engine.js";
import { readMemoryHeadroom } from "./instance/memory-headroom.js";
import { defaultWorkerCap } from "./apps/actions/worker-cap.js";
import { isFirstPartyAction } from "./apps/first-party-action.js";
import { bumpModuleEnvEpoch } from "./apps/actions/module-loader.js";
import { ActionWorkerCoordinator } from "./apps/actions/action-subprocess.js";
import { endInterruptedRuns } from "./apps/actions/restart-recovery.js";
import { WorkerRpcServer } from "./apps/actions/worker-rpc.js";
import { setWorkerRpcInProcessDispatcher } from "./apps/actions/worker-rpc-client.js";
import { connectionTyping, observeTurnWith } from "./core/connection-typing.js";
import { ConnectionStatusMarks } from "./concierge/connection-status.js";
import { AgentRunner } from "./core/agent-runner.js";
import type { ChatResetPolicy } from "./core/chat-reset-policy.js";
import {
  AnthropicProvider,
  ClaudeAccount,
  CodexAppServerManager,
  CodexAppServerProvider,
  createModelAccounts,
  createModelResolver,
  createTierModelsSetting,
  createDefaultProviders,
  createDefaultProviderSetting,
  followingSelection,
  isModelSelectionId,
  runsOnRomeCredits,
  MODEL_SELECTIONS,
  type DefaultProvider,
  type ModelResolutionErrorPayload,
  type ProviderId,
  DrizzleSessionRepository,
  codexLoginKind,
  SharedCodexAccountService,
  romeCreditsProxyRoutes,
  resolveAgentPolicy,
  createSystemPrompts,
} from "./agent/index.js";
import { SkillLoader } from "./app-host/skill-loader.js";
import { createPromptSources } from "./app-host/prompt-sources.js";
import { startCodexLoginChoice } from "./rome-cloud/codex-login.js";
import { createConversationTitleGenerator } from "./core/conversation-title.js";
import { createSessions, drizzleTurnTiers } from "./agent/index.js";
import {
  type ChannelSurfaces,
  MESSAGING_CHANNEL_SURFACE,
  sessionOpeningFor,
} from "./core/session-opening.js";
import { chatPromptFacts } from "./core/chat-prompt-facts.js";
import { ROME_AGENT_TRAITS } from "./concierge/agent-traits.js";
import { registerAgentNameAction } from "./app-host/agent-name-action.js";
import { registerCallVoiceAction } from "./voice-output/call-voice-action.js";
import { createSpeakingChanges } from "./voice-output/speaking-settings.js";
import { agentToolNames, registerAgentTools } from "./wiring/agent-tools.js";
import { routineCreationService } from "./routines/create.js";
import { registerShowFileAction } from "./assets/show-file-action.js";
import { registerPersonalDataActions } from "./personal-data/actions.js";
import { PersonalDataRepository } from "./personal-data/repository.js";
import type { Device, Devices } from "./devices/devices.js";
import { createDevices } from "./devices/index.js";
import { registerMailActions } from "./connections/mail-search.js";
import {
  pullOf,
  registerPullActions,
  sourcesOf as pullSourcesOf,
} from "./connections/pull-actions.js";
import { ConnectionActions } from "./connections/connection-actions.js";
import { RomeAddedServices } from "./connections/added-services.js";
import { RomeConnections } from "./connections/connection-layer/connections.js";
import { eventAccountFor } from "./connections/connection-layer/event-account.js";
import { eventMeant } from "./connections/connection-layer/event-meant.js";
import { remoteMcp } from "./connections/mcp/adapter.js";
import { signIn as signInToMcp } from "./connections/mcp/sign-in.js";
import { hashArgs } from "./apps/actions/replay.js";
import { heldConnections } from "./connections/held-connections.js";
import { EVENT_PUBLISHER } from "./connections/connection-layer/following.js";
import { currentCallOf } from "./connections/connection-layer/old-calls.js";
import { EventSubscriptionsRepository } from "./db/repositories/event-subscriptions.js";
import { cloudSecretOf } from "./db/repositories/cloud-secret.js";
import { takeOverMailWatch } from "./db/repositories/old-mail-watches.js";
import { registerGithubWatchActions } from "./connections/github/watch-actions.js";
import { GITHUB_EVENT_HEADER } from "./connections/github/events.js";
import { keepEarlierEvents } from "./connections/github/earlier-events.js";
import { githubFormerUrls, githubReceiver } from "./connections/github/former-urls.js";
import { githubSubscriptions } from "./connections/github/subscriptions.js";
import { adoptGithubAppWatches } from "./db/repositories/github-app-watches.js";
import { GithubWebhooks } from "./db/repositories/github-webhooks.js";
import { githubAppInstall } from "./connections/github-app/install.js";
import { notionPages } from "./connections/notion/pages.js";
import { connectCardLabel, isOAuthProvider } from "./connections/oauth/oauth-providers.js";
import { githubShellUse, keepGithubShellCopies } from "./connections/github/shell-copies.js";
import { readGithubAccessTokenFile } from "./connections/oauth/provider-token-files.js";
import { createLinkPreviews } from "./link-previews/index.js";
import { COMPOSIO_SERVICES, ComposioConnections } from "./composio/index.js";
import { composioGateway } from "./composio/gateway.js";
import { composioSource } from "./api/routes/composio-connections.js";
import { connectableKinds } from "./connections/connect-card.js";
import { describedDevices } from "./device-abilities/described-devices.js";
import { PERSONAL_DATA_SOURCES } from "./personal-data/sources/index.js";
import { ConciergeService, GUARDIAN_LANGUAGE_SETTING_KEY } from "./concierge/service.js";
import { chatsTaskChatMessages } from "./concierge/task-chat.js";
import { openChannelChat } from "./connections/open-chat.js";
import { VisitorProfilesRepository } from "./access/visitor-profiles.js";
import { createConciergeOwners, recipientOf } from "./concierge/owners.js";
import { privateChildren, privateOwnerOf } from "./webchat/privacy.js";
import {
  type ConciergeOwner,
  conciergeOwnerOf,
  GUARDIAN_OWNER,
  ownerOfChat,
} from "./webchat/owner.js";
import { actorOfOwner } from "./access/owner-actor.js";
import { legacyRoutineActor } from "./routines/legacy-actor.js";
import { continuationActor, continuationHasSeveralPeople } from "./webchat/continuation-actor.js";
import { TaskChecks } from "./concierge/task-checks.js";
import { registerTaskRunAction, TaskSchedules } from "./concierge/task-schedule.js";
import { turnDownApprovals } from "./concierge/approval-expiry.js";
import { ConciergeTasks } from "./concierge/tasks.js";
import { ConciergeTasksRepository } from "./db/repositories/concierge-tasks.js";
import { buildConciergeTools } from "./concierge/tools.js";
import { backfillChatMemory } from "./concierge/chat-memory-backfill.js";
import { createChatMemory } from "./concierge/chat-memory.js";
import { taskChatInstructions } from "./concierge/conclusion.js";
import { agentOfKindIn } from "./concierge/on-connection.js";
import { startConciergeEvents } from "./concierge/events.js";
import { settleMarksAfterRestart } from "./concierge/restart-marks.js";
import { startFollowing } from "./concierge/following.js";
import { createComposioServices } from "./concierge/composio-services.js";
import { timezoneOfOwner } from "./concierge/follow-settings.js";
import { createMailDefaults } from "./concierge/mail-defaults.js";
import { startServiceFollows } from "./concierge/service-follows.js";
import { MAILBOXES, NewMail } from "./concierge/new-mail.js";
import { createWatchSources } from "./concierge/watch-sources.js";
import { ConnectionIntros } from "./concierge/connection-intros.js";
import { type ConnectOrigin, ConnectOrigins } from "./connections/connect-origins.js";
import {
  connectionMessaging,
  type GrantAccount,
  ConnectionRegistry,
  DrizzleConnectionsRepository,
  settled,
  startExpiringCredentialRenewal,
  SetupManager,
  workingFeature,
} from "./connections/index.js";
import { listConnectionViews } from "./api/routes/connections.js";
import { communities } from "./api/routes/trusted-installations.js";
import { requestRomeCloudAccount } from "./api/routes/setups.js";
import {
  guardianPerson,
  ownBrowserPerson,
  sessionPerson,
  visitorPerson,
} from "./access/session-person.js";
import { commitCreditChoices } from "./commit-credit/choices.js";
import { githubAccounts } from "./commit-credit/github-accounts.js";
import { romeCloudGitHubLink } from "./commit-credit/rome-cloud.js";
import { commitCredit } from "./commit-credit/wiring.js";
import { discordAccounts } from "./chats/connected-accounts/discord-accounts.js";
import { slackAccounts } from "./chats/connected-accounts/slack-accounts.js";
import { ConciergeFollowItemsRepository } from "./db/repositories/concierge-follow-items.js";
import { createAppStartedDispatcher } from "./apps/app-started.js";
import { AgentSessionBridge } from "./core/agent-session-bridge.js";
import type { TurnOpening } from "./core/turn-opening.js";
import { stopActiveConversationTurn } from "./core/chat-stop.js";
import { createChatTurns } from "./core/chat-turns.js";
import { CapabilityDiscovery } from "./core/capability-discovery.js";
import { Events } from "./events/events.js";
import { type EventCatalog, searchEventCatalog } from "./events/event-search.js";
import { EventService } from "./events/event-service.js";
import { MailSubscriptions } from "./concierge/mail-subscriptions.js";
import { collectMail } from "./concierge/mail-collector.js";
import { EventSources } from "./events/event-sources.js";
import { RoutinesRepository, toRoutine } from "./db/repositories/routines.js";
import { RoutineRunsRepository } from "./db/repositories/routine-runs.js";
import { RoutineEngine } from "./routines/engine.js";
import { routineWorkerCalls } from "./app-host/routine-calls.js";
import {
  pauseRetiredEventRoutines,
  retiredEventNotice,
} from "./routines/retired-event-routines.js";
import { appRoutinePauser, deleteRoutinesOfRemovedApps } from "./routines/app-routine-pauser.js";
import { instanceWorkerCalls } from "./app-host/instance-calls.js";
import { agentWorkerCalls } from "./app-host/agent-calls.js";
import { sessionWorkerCalls } from "./app-host/session-calls.js";
import { chatWorkerCalls } from "./app-host/chat-calls.js";
import { DeviceActions } from "./app-host/device-actions.js";
import { registerOlderDeviceActions } from "./app-host/device-agent-tools.js";
import { moveSavedDeviceCalls } from "./app-host/moved-device-calls.js";
import { nameOnlyAccount } from "./app-host/only-account-calls.js";
import { carrySavedDeviceCalls, deviceChoiceNotice } from "./app-host/saved-device-calls.js";
import { connectionToolWorkerCalls, type MainTools } from "./app-host/connection-tool-calls.js";
import { githubWatchWorkerCalls } from "./app-host/github-watch-calls.js";
import { composioWorkerCalls } from "./app-host/composio-calls.js";
import { registerComposioAction } from "./composio/actions.js";
import { connectionWorkerCalls } from "./app-host/connection-calls.js";
import {
  resolveOneOffDate,
  ScheduleTriggerProvider,
} from "./routines/schedule-trigger-provider.js";
import type { Routine, Trigger } from "./routines/types.js";
import { resolveGuardianTimezone } from "./instance/timezone.js";
import { EventBusTriggerProvider } from "./routines/event-bus-trigger-provider.js";
import { nameStoredSources, type ServiceEvents } from "./routines/event-source.js";
import { RESUME_SESSION_ACTION } from "./routines/defer.js";
import { ManualTriggerProvider } from "./routines/manual-trigger-provider.js";
import type { EmailInboundResult } from "./connections/kinds/email/email-control.js";
import { startApi, type ApiHandle, type ApiDeps } from "./api/index.js";
import { ReleaseNotes } from "./instance/system-upgrade/release-notes.js";
import { SystemUpgradeService } from "./instance/system-upgrade/service.js";
import { HostExecutionService } from "./apps/host-execution/service.js";
import { createHostWorkerRecovery } from "./apps/host-execution/worker-recovery.js";
import { Permissions } from "./access/permissions.js";
import { loadAppPermissions } from "./apps/app-permissions.js";
import { DashboardAccessState } from "./access/dashboard-access-state.js";
import { DashboardAccessStore } from "./access/dashboard-access-store.js";
import { teamInviteDelivery } from "./access/team-invites.js";
import {
  VisitorAllowListSync,
  syncStoredVisitorAllowList,
} from "./access/visitor-allowlist-sync.js";
import { PhoneWatching } from "./lib/phone-watching.js";
import { DashboardActivity } from "./lib/dashboard-activity.js";
import { callerNotifyService, reachesGuardianOwn } from "./app-host/caller-notify.js";
import type { ToolTurn } from "./apps/actions/agent-tool.js";
import { ApprovalHandler, executionRequester } from "./apps/actions/approval-handler.js";
import { createBackendTurnRunner } from "./app-host/backend-turn.js";
import { emitAgentMessage } from "./apps/actions/runtime-events.js";
import { entrance as entranceOf } from "./participation/entrance.js";
import { unknownSenders } from "./participation/unknown-senders.js";
import { answerUnknownSenders } from "./chats/connected-accounts/unknown-sender-answer.js";
import { wakeGateLoader } from "./participation/wake-gate/index.js";
import { directMessageNames } from "./chats/accounts/direct-message-names.js";
import { ownAccountNames, ownAccountsShown } from "./connections/own-account-name.js";
import { ensureProfileMemoryInitialized, resolveProfileMemoryPath } from "./profile-memory.js";
import { ensureProfileExampleAppsSeeded } from "./profile-example-apps.js";
import type { EmailAdapter, EmailSettings } from "./connections/kinds/email/email.js";
import {
  resolveWebchatContinuationDeviceFolder,
  resolveWebchatContinuationWorkingDir,
} from "./webchat/projects.js";
import { createAgentTurnStreamRegistry } from "./core/agent-turn-stream-registry.js";
import {
  subagentLiveTurns,
  subagentSessions,
  subagentTurnLog,
} from "./core/subagent-call-ports.js";
import { assertCoreRequiredAppsPacked, deriveCoreRequiredApps } from "./wiring/core-required.js";
import { installFirstPartyAppsAtBoot } from "./apps/boot-upgrade.js";
import { preserveRecapOptOutAtBoot } from "./apps/recap-upgrade.js";
import { createRomeCloudListingClient } from "./apps/rome-cloud-listing-client.js";
import { createArtifactReferenceResolver } from "./apps/artifact-reference.js";
import { createArtifactLoadFailureReporter } from "./apps/artifact-load-failure-reporter.js";
import {
  agentFolders,
  ensureProfileDevAppsDirInitialized,
  getProfileAppActionSchemaCachePath,
  getProfileAppsLockfilePath,
  getProfileDir,
  getProfileInstalledAppsDir,
  getProjectRoot,
  getReleaseNotesCacheDir,
} from "./paths.js";
import { LOCAL_TELEMETRY_FILE } from "./local-telemetry/index.js";
import { createAppActionsSubscriber, registerAppActions } from "./app-host/app-actions-wiring.js";
import { ChannelMessageHooks } from "./app-host/channel-message-hooks.js";
import { enteredChannels } from "./app-host/entered-channels.js";
import { deprecatedRunsOwnTurns } from "./app-host/deprecated-runs-own-turns.js";
import {
  ANSWER_MESSAGE_ACTION,
  answerArgs,
  answerMessageAction,
  answerRunContext,
} from "./chats/answering/answer-action.js";
import { ConnectionMessages } from "./chats/answering/listener.js";
import {
  createCodexImageGenerationProvider,
  createImageGenerationService,
  createRomeCreditsImageProvider,
} from "./capabilities/image-generation/index.js";
import {
  buildRuntimeStatusEntries,
  createRuntimeStatusSubscriber,
  createRuntimeStatusFailureTracker,
  writeAppRuntimeStatus,
} from "./apps/runtime-status-subscriber.js";
import { createAppDomain, createBundleFetcher } from "./apps/index.js";
import { createAppStoreService } from "./apps/store-service.js";
import { AppLifecycleService } from "./apps/lifecycle-service.js";
import { createAppRuntimeRepositories } from "./app-host/repositories.js";
import {
  deprecatedGuardianProfile,
  deprecatedPolicyEngine,
  deprecatedPortsFor,
} from "./app-host/deprecated-app-ports.js";
import {
  ARTIFACT_LEGACY_BINDINGS_SETTING,
  isCoreMainAgentId,
  parseLegacyArtifactBindings,
} from "./apps/artifact-id.js";
import { AGENTS_KIND, ownAccountAgentOf } from "./connections/kinds/agents/descriptor.js";
import { autoConnectEmail } from "./connections/kinds/email/descriptor.js";
import { registerBuiltinConnections } from "./wiring/connection-kinds.js";
import type { KindMount } from "./connections/kind-mount.js";
import { feishu } from "./connections/kinds/feishu/index.js";
import { LINE_KIND, line } from "./connections/kinds/line/index.js";
import { linkedin } from "./connections/kinds/linkedin/index.js";
import {
  DISCORD_APP_KIND,
  discordApp,
  isDiscordFrame,
  romeCloudDiscordApp,
} from "./connections/kinds/discord-app/index.js";
import {
  ChatSettingsRepository,
  ChatSettingsService,
  chatCommands,
  heardUnlessSwitchedOff,
  settingsKindOf,
} from "./chat-settings/index.js";
import { recordGrantAccounts } from "./connections/grant-accounts.js";
import { convertOlderGrants } from "./connections/older-grants.js";
import { AppConnectionBroker, retireConnectionApprovals } from "./connections/app-connections.js";
import { removeUnconnectedAccounts } from "./connections/unconnected-accounts.js";
import { createAppDbMigrationSubscriber } from "./apps/db-migration-subscriber.js";
import { createAppOgImageSubscriber } from "./apps/og/subscriber.js";
import { createOgImageStore } from "./apps/og/store.js";
import { isResolvedApp, type ResolvedApp } from "./apps/state.js";
import type { RomeAppRuntimeServices } from "./apps/context.js";
import { AppApiDispatcher } from "./app-host/api.js";
import { appMailboxReceiver } from "./app-host/mailbox-receiver.js";
import {
  RelayDrainer,
  buildRelayReplayRequest,
  type DeliverFn,
  type RelayDrain,
} from "./relay/drainer.js";
import {
  endpointOf,
  mailboxRequest,
  type MailboxRequest,
  type Receiver,
  routeByUrl,
  statusOfAnswer,
} from "./relay/router.js";
import { createSlackAppWebApi } from "./connections/kinds/slack-app/web-api.js";
import { romeCloudSlackApp } from "./connections/kinds/slack-app/rome-cloud.js";
import { slackAppTeam } from "./connections/kinds/slack-app/index.js";
import { SLACK_APP_KIND } from "./connections/kinds/slack-app/descriptor.js";
import { isSlackFrame } from "./connections/kinds/slack-app/deposit.js";
import { PostedEvents } from "./connections/posted-events.js";
import { accountHolder, headerOf, kindReceiver, SetupHolds } from "./connections/mailbox.js";
import { MailboxClaims } from "./relay/mailbox-claims.js";
import {
  RELAY_SETTING_KEY,
  deriveDepositUrl,
  resolveRelayDrains,
  relayDrainsEqual,
  sanitizeDrainUrl,
  type RelayDrainSetting,
} from "./relay/settings.js";
import {
  FavorDispatchRunner,
  FavorRequirementSync,
  RomeCloudFavorService,
} from "./favors/index.js";
import { ChatEvents as ChatsEvents } from "./chats/storage/events.js";
import { chatsWiring } from "./chats-wiring.js";
import {
  HEARD_FOR_MS,
  type InboundRecording,
  inboundRecording,
} from "./connections/inbound-recording.js";
import { messagesSaid } from "./sessions/messages-said.js";
import { ChatsWebChatRepository } from "./webchat/chats-webchat-repository.js";
import type { MessagePageCursor } from "./webchat/repository.js";
import { chatAttachmentDirectory } from "./connections/inbound/attachment-files.js";

async function main() {
  const config = loadConfig();

  if (config.database.type === "sqlite") {
    const dbPath = config.database.sqlitePath;
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  ensureProfileMemoryInitialized();
  ensureProfileDevAppsDirInitialized();
  // Seed example/reference apps (e.g. morning-brief) into projects/example-apps
  // as editable starters — copy-if-missing, never installed, never clobbering edits.
  ensureProfileExampleAppsSeeded();

  initTelemetry();
  startEventLoopDelayMetric();
  const tracer = getTracer("rome");

  const db: DrizzleDb = getDb(config.database);

  // Bare system migrations first; app migrations are run after the catalog
  // boots so we have the resolved DB metadata for each installed app.
  // System migrations are load-bearing: every repository, agent, and channel
  // adapter wired below assumes the resolved schema. Booting on a stale/partial
  // schema produces cascading, misleading failures downstream, so a failure
  // here aborts boot with a single structured root-cause ERROR (flushed to
  // ClickStack) rather than degrading. Re-thrown to `main().catch`, which owns
  // the bounded flush + exit.
  try {
    await runMigrations(config.database);
  } catch (err) {
    log.error("System migration failed at boot; aborting startup", {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw err;
  }

  // Read on each call, so the registry built below answers it.
  const channelRecords = new ChannelRecordsRepository(db, (kind) =>
    accountLinkOf(connectionRegistry)(kind),
  );
  const connectedAccounts = new ConnectedAccountsRepository(db);
  // Read on each call, so the registry built below answers it.
  // The kind of connection decides each account's agent: the Concierge for a
  // kind that asks for it, such as Rome's Slack app, and main for every other
  // (docs/architecture/channels.md#an-accounts-agent).
  const accountAgents = {
    kindOf: (connectionId: string) => connectionKindOf(connectionRegistry)(connectionId),
    agentOfKind: (kind: string) => agentOfKindIn(connectionRegistry)(kind),
  };
  // The connection kind a channel name belongs to. Whatever is keyed by connection kind, such
  // as a descriptor or a channel policy, reads it.
  const connectionKindOfChannel = (name: string) => channelRecords.connectionKindOf(name);
  // The platform a channel's accounts live on, for a row that still names a
  // channel.
  const platformOfChannel = (name: string) => channelRecords.platformOfChannel(name);
  const whatsAppStoreRepo = new WhatsAppStoreRepository(db);
  const whatsAppAccounts = new WhatsAppAccounts(whatsAppStoreRepo);
  const linkedInStoreRepo = new LinkedInStoreRepository(db);
  const linkedInAccounts = new LinkedInAccounts(linkedInStoreRepo);
  const sentinelLogRepo = new SentinelLogRepository(db, platformOfChannel);
  // What each platform says about the accounts Rome meets. The two address
  // books fill it after each sync and once now, so a dropped cache is rebuilt.
  const accountProfilesRepo = new AccountProfilesRepository(db);
  const accountProfiles = new AccountProfiles(accountProfilesRepo);
  const refreshWhatsAppProfiles = () =>
    accountProfiles.refresh(platformOf("whatsapp"), whatsAppAccounts);
  const refreshLinkedInProfiles = () =>
    accountProfiles.refresh(platformOf("linkedin"), linkedInAccounts);
  refreshWhatsAppProfiles();
  refreshLinkedInProfiles();
  const approvalsRepo = new ApprovalsRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const computerUse = new ComputerUseService(settingsRepo);

  // A slug adopted at runtime (POST /api/instance/adopt) outlives a crash of
  // this process: the daemon respawns it with the container's original env (the
  // pool slug), so while the env still holds that slug the adopted one wins. A
  // container recreated with a newer .env keeps its env, and the record is
  // dropped. Before the API and apps start.
  const adopted = decideAdoptedSlug(
    await settingsRepo.get(INSTANCE_SLUG_SETTING_KEY),
    resolveInstanceSlug(),
  );
  if (adopted.action === "apply") applyInstanceSlug(adopted.slug);
  else if (adopted.action === "discard") await settingsRepo.delete(INSTANCE_SLUG_SETTING_KEY);

  // Instance token: the DB is the single runtime read path. A cloud VM
  // gets ROME_INSTANCE_TOKEN injected into its env — seed it into the DB so the
  // runtime reads one place (upserts every boot, so a rotated env token follows).
  // Desktop/local have no env token and enroll later via the in-app OAuth flow;
  // either way, hydrate the in-memory cache from the DB before anything reads it.
  if (await seedInstanceTokenFromEnv(settingsRepo)) {
    log.info("Seeded instance token from environment into database");
  }
  await hydrateInstanceToken(settingsRepo);
  const turnOriginOff = (originId: string) => {
    for (const spec of PERSONAL_DATA_SOURCES)
      personalDataRepo.setState(spec.source, originId, "off");
  };
  const deviceModule = createDevices({ db, turnOffSyncedData: turnOriginOff });
  // Set once the routine engine runs.
  let followDevices: ((devices: readonly Device[]) => void) | undefined;
  const described = describedDevices(
    {
      list: () =>
        Effect.tap(deviceModule.list(), (list) => Effect.sync(() => followDevices?.(list))),
    },
    (error) => log.warn("Could not read the devices for connect_service", { error: String(error) }),
  );
  const readDescribedAgain = Effect.sync(described.readAgain);
  const devices: Devices = {
    ...deviceModule,
    rename: (device, name) =>
      Effect.tap(deviceModule.rename(device, name), () => readDescribedAgain),
    remove: (device) => Effect.tap(deviceModule.remove(device), () => readDescribedAgain),
    receiveReport: (report) =>
      Effect.tap(deviceModule.receiveReport(report), () => readDescribedAgain),
  };
  const provisionNodeCaller = createNodeCallerProvisioner();

  // App keys: guardian-entered values go live in process.env before any app
  // code, action worker, or route can read them. Operator-set env always wins;
  // the injector records those as overridden instead of clobbering.
  const appKeysRepo = new AppKeysRepository(db);
  const appKeyInjector = new AppKeyInjector();
  for (const row of await appKeysRepo.listWithValues()) {
    appKeyInjector.apply(row.name, row.value);
  }

  const policiesRepo = new PoliciesRepository(db);
  // Chats' places and what was said in them (docs/domains/chats.md), the
  // adapters that feed them, and Agents' speakers and turn links over them.
  const chatsWired = chatsWiring(db, {
    accountOf: (channel) => channelRecords.accountOf(channel),
    platformOfChannel,
    channelsOn: (platform) => channelRecords.namesOn(platform),
  });
  const chatsEvents = new ChatsEvents();
  // Every agent session's records, which the dashboard and the connections
  // both write, with a private chat's children kept private to its owner.
  const sessionRecords = new SessionRecords(db, privateChildren);
  // The dashboard's sessions, with each dashboard chat's messages in Chats.
  const webchatRepo = new ChatsWebChatRepository(db, {
    chats: chatsWired.chats,
    lines: chatsWired.messages,
    links: chatsWired.links,
    records: sessionRecords,
  });
  await webchatRepo.recoverInterruptedInputs();
  // Only turns within a day of the newest one, so the stopped process's turns
  // end however long Rome was down, and traces older crashes left open stay.
  const endedTurns = await webchatRepo.endInterruptedTurns(24 * 60 * 60 * 1000);
  if (endedTurns.length > 0) {
    log.warn("Ended turns a stopped Rome process left running", { turns: endedTurns.length });
  }
  const appSpeakers = {
    chats: chatsWired.chats,
    adapters: chatsWired.adapters,
    speakers: chatsWired.speakers,
  };
  const appRuntimeRepositories = createAppRuntimeRepositories({
    settingsRepo,
    webchatRepo,
    speakers: appSpeakers,
    // Apps read and write their chats in Chats. A speaker sends through the
    // raw channel, so its send goes on record once.
    inChats: {
      reads: { db, reads: chatsWired.reads, webchatRepo },
      writes: {
        webchatRepo,
        chats: chatsWired.chats,
        messages: chatsWired.messages,
        speakers: chatsWired.speakers,
        replies: chatsWired.replies,
        links: chatsWired.links,
        lines: chatsWired.speakerMessages,
        adapters: chatsWired.adapters,
        // `builtChannels` is set further down, before any app runs.
        channel: (name) => builtChannels?.find((channel) => channel.name === name) ?? null,
        open: (input) => openChannelChat({ records: sessionRecords, speakers: appSpeakers }, input),
      },
    },
    // `routineEngine` is built further down; the closure only runs on a
    // profile write, which happens after boot.
    guardianProfile: deprecatedGuardianProfile({
      db,
      settingsRepo,
      reactivateFloating: () => routineEngine.reactivateFloating(),
    }),
  });
  const actionExecutionsRepo = new ActionExecutionsRepository(db);
  const usageOutboxRepo = new UsageOutboxRepository(db);
  const executionJournalRepo = new ExecutionJournalRepository(db);
  const webhookInvocationsRepo = new WebhookInvocationsRepository(db);
  // Made here so the Concierge can tell whether a visitor is still served; it
  // is loaded from the members further down, after their backfill.
  const dashboardAccessState = new DashboardAccessState();
  const routinesRepo = new RoutinesRepository(db);
  const personalDataRepo = new PersonalDataRepository(db, PERSONAL_DATA_SOURCES);
  const routineRunsRepo = new RoutineRunsRepository(db);
  // Runs before the action engine, routine engine, and ingress below exist, so
  // every `running` row it ends belongs to the stopped process.
  const interrupted = await endInterruptedRuns(
    { executions: actionExecutionsRepo, routineRuns: routineRunsRepo },
    new Date(),
  );
  if (interrupted.executions > 0 || interrupted.routineRuns > 0) {
    log.warn("Ended runs a stopped Rome process left running", interrupted);
  }

  // Connection registry (use side). Descriptors are registered here at boot, but
  // the load()/import that hydrate + rebuild live connections run LATER — after
  // the message hook exists, so the first chat unlock can attach its subscription.
  // Each Connection of a connection kind with a Talk backs one channel, recorded and
  // released in the same transaction as the Connection. A newly connected
  // account of a linkable connection kind gets an opaque id, so it never shares an id
  // with an account that came before it.
  const talks = (connectionKind: string) =>
    connectionRegistry.getDescriptor(connectionKind)?.capabilities.messaging !== undefined;
  const connectionsRepository = new DrizzleConnectionsRepository(db);
  // Where each connect started, and what Rome posts once its account is
  // connected; the posting starts once the Concierge runs, below.
  const connectOrigins = new ConnectOrigins();
  let connectionIntros: ConnectionIntros | null = null;
  // Read after the transaction that saved the connection commits.
  const announceConnected = (
    connectionKind: string,
    connectionId: string,
    event: { account?: GrantAccount; origin?: ConnectOrigin },
    reconnected = false,
  ) => {
    const { account } = event;
    // A setup's grant carries where it started; a connect through Rome
    // Cloud's own pages left it here.
    const origin = event.origin ?? connectOrigins.take(connectionKind);
    setImmediate(() => {
      const descriptor = connectionRegistry.getDescriptor(connectionKind);
      if (!connectionIntros || !descriptor) return;
      const mail = MAILBOXES.some(({ kind }) => kind === connectionKind);
      if (!mail && !origin?.chatId) return;
      // Both GitHub kinds go by GitHub, as on the Connections page.
      const label = isOAuthProvider(connectionKind)
        ? connectCardLabel(connectionKind)
        : (descriptor.label ?? connectionKind);
      const all = held.all().filter((each) => each.kind === connectionKind);
      const named = all.length > 1 && all.find((each) => each.connectionId === connectionId);
      void connectionIntros.connected({
        kind: connectionKind,
        label: named ? `${label} (${named.account})` : label,
        accountKey: account
          ? `${account.platform}:${account.accountId}`
          : `${connectionKind}:${connectionId}`,
        connectionId,
        ...(mail ? { mail } : {}),
        ...(origin?.owner ? { owner: origin.owner } : {}),
        ...(origin?.chatId ? { fromChat: origin.chatId } : {}),
        ...(reconnected ? { reconnected: true } : {}),
      });
    });
  };
  // Rome's accounts, by the platform and the platform's id, and the
  // connections that reach them.
  let mailCollectionChanged = () => {};
  /** Mailboxes whose sign-in is being saved. They can be read once that has unlocked them. */
  const mailToOpen = new Set<string>();
  let keepOnlyAccount: (
    tx: DrizzleTx,
    added: { id: string; connectionKind: string; platform?: string },
  ) => void = () => {};
  const accounts = romeAccounts(connectionsRepository);
  const connectionRegistry: ConnectionRegistry = new ConnectionRegistry({
    repository: connectionsRepository,
    onEvent: (tx, event) => {
      const { connection } = event;
      if (connection.connectionKind === "google" || connection.connectionKind === "microsoft") {
        if (event.kind === "disconnected") queueMicrotask(() => mailCollectionChanged());
        if (event.kind === "connected" || event.kind === "fixed") mailToOpen.add(connection.id);
      }
      switch (event.kind) {
        case "connected": {
          const record = event.connection;
          const claimed = { ...record, domain: domainOf(event.profile), account: event.account };
          const platform =
            event.account?.platform ?? platformOf(record.connectionKind, claimed.domain);
          keepOnlyAccount(tx, {
            ...record,
            ...(talks(record.connectionKind) ? { platform } : {}),
          });
          if (event.granted) {
            announceConnected(record.connectionKind, record.id, event);
          }
          if (!talks(record.connectionKind)) return;
          channelRecords.claim(tx, claimed, record.createdAt);
          connectedAccounts.add(tx, record.id, accountAgents.agentOfKind(record.connectionKind));
          rememberOwnAccountProfile(
            accountProfilesRepo,
            tx,
            connectionRegistry.getDescriptor(record.connectionKind),
            event.account,
            event.profile,
          );
          // A channel that now knows its account moves its legacy chats
          // before it hears anything.
          backfillLegacyChatsIn(tx);
          return;
        }
        case "fixed":
          // A reconnect offers nothing again, but the chat it started from hears of it.
          announceConnected(connection.connectionKind, connection.id, event, true);
          if (!talks(connection.connectionKind) || !event.account) return;
          channelRecords.ensureAccount(tx, connection, event.account, new Date());
          connectedAccounts.add(
            tx,
            connection.id,
            accountAgents.agentOfKind(connection.connectionKind),
          );
          rememberOwnAccountProfile(
            accountProfilesRepo,
            tx,
            connectionRegistry.getDescriptor(connection.connectionKind),
            event.account,
            event.profile,
          );
          backfillLegacyChatsIn(tx);
          return;
        case "disconnected": {
          // The connected account and its agent stay: a disconnect removes
          // only Rome's reach (docs/domains/chats.md#connected-account). A
          // link the move to account keys never placed has no account to stay
          // on, so it goes with the connection.
          channelRecords.vacate(tx, connection.id);
          connectedAccounts.forgetUnplaced(tx, connection.id);
          addedServices.remove(tx, connection.connectionKind);
          return;
        }
      }
    },
  });
  const addedServices = new RomeAddedServices({
    db,
    registry: connectionRegistry,
    access: {
      signIn: (address, interact, ctx) =>
        signInToMcp(
          { address, returnTo: new URL("/callback", getInstanceOrigin()).href },
          interact,
          ctx,
        ),
      adapterOf: remoteMcp,
    },
  });
  const channelOf = recordedChannelOf(channelRecords, talks);
  const linkOf = accountLinkOf(connectionRegistry);
  // Whether a channel speaks as one of Rome's own accounts, such as Rome's
  // Discord app, and not as a person's own, such as the guardian's Telegram.
  const speaksAsRomesOwnAccount = (channel: string): boolean => {
    const record = channelRecords.byId(channel);
    return !!record && linkOf(record.connectionKind) === "own_account";
  };
  const giveOwnAgent = ownAgentAccount(db, AGENTS_KIND);
  // What people say or press on a connection passes this before it starts
  // anything (docs/domains/participation.md#entry).
  const entrance = entranceOf<TeamActor | CommunityActor>(accountEntryPort({ db }));
  const readBotsOfPersons = botsOfPersons(createIdentity(db));
  // The platform a message's sender is on. A grant that recorded no account
  // still names its platform by its channel.
  const senderPlatformOf = (connectionId: string, message: ChannelMessage): string =>
    accounts.accountOf(connectionId)?.platform ?? platformOfChannel(message.channel);
  const accountCodes = accountCodeContext(db);
  const unheardSpaces = new UnheardSpaces(db);
  // Sending and receiving on every account, and what each one's app can do.
  const messaging = connectionMessaging(
    connectionRegistry,
    (id) => accounts.accountOf(id),
    unheardSpaces,
    linkOf,
  );
  const heardAccountCode = accountCodeAdmission({
    codes: accountCodes,
    linkOf,
    registry: connectionRegistry,
    messaging,
    platformOf: senderPlatformOf,
  });
  // A code any channel's history read finds, from the platform or from a copy
  // Rome mirrors, is voided before the page is handed on, as admission voids
  // one heard live.
  const readBack = accountCodeReadBack({ codes: accountCodes });
  // Read at each message, once the chat settings below exist.
  const heardInChat = heardUnlessSwitchedOff({
    settings: { get: (ref) => chatSettings.get(ref) },
    rulesOf: (connectionKind) =>
      connectionRegistry.getDescriptor(connectionKind)?.capabilities.messaging?.chatRules,
  });
  // Every sender is admitted: Rome never asks a sender to pair. Only an account code is taken out of
  // the chat, and every message said in a chat switched off, or in a space
  // where Rome does not listen, but a stop said to Rome.
  const admit: Admission = async (connectionId, connectionKind, message, listening) => {
    // Before the inbox resolves the sender, so the first message already
    // reads as the guardian's.
    const ownAgent = connectionKind === AGENTS_KIND ? ownAccountAgentOf(message) : null;
    if (ownAgent) giveOwnAgent(ownAgent);
    await readBotsOfPersons(senderPlatformOf(connectionId, message), message);
    // A code said where Rome does not hear is still voided.
    if (!(await heardAccountCode(connectionId, connectionKind, message, listening))) return false;
    return heardInChat(connectionId, connectionKind, message, listening);
  };
  const entryOf: MessageEntry = (connectionId, message, installation) =>
    entrance.message({
      platform: senderPlatformOf(connectionId, message),
      id: message.senderId,
      installation,
    });
  // How app actions — here and, over RPC, in workers — send and read on
  // channels by name. The channel list is built further down, and the connection kind
  // answers from the Connections alone until then (startup hooks, approvals).
  let builtChannels: ReturnType<typeof channelList> | undefined;
  // The built channels, and each that joins later, recording what is sent on
  // them in Chats. An approval's card goes out on these, so it is on record as
  // the platform shows it.
  const recordedChannels: Channel[] = [];
  // The dashboard chat is Rome's own channel, which no Connection backs.
  const webchat = webchatChannel(webchatRepo);
  const channelsService = createChannelsService({
    channels: () => builtChannels,
    own: [webchat],
    registry: connectionRegistry,
    messaging,
    channelOf,
    platformOf: (name: string) => channelRecords.platformOf(name),
    accounts,
    shownAs: ownAccountsShown(connectionRegistry),
  });
  const approvalCardChannels = recordedCardChannels(channelsService, () => recordedChannels);
  keepApprovalCardsCurrent({ approvals: approvalsRepo, messages: webchatRepo });
  // The agents this Rome can message, one read for their accounts and for
  // sending by name.
  const listedAgents = externalAgents({
    client: createRomeCloudAgentsClient(),
    isConnected: () => connectionRegistry.find(AGENTS_KIND).some((conn) => conn.isUnlocked("chat")),
  });
  const agentNameResolver = createAgentNames(listedAgents);
  // Grant setups: in-memory session store keyed per grant,
  // sharing the registry (descriptor lookup + terminal write). A connect signed
  // in as the guardian's own account gives it to the guardian. Drives the generic setup
  // routes; created here so descriptors registered later expose their setup.
  const setupManager = new SetupManager({
    registry: connectionRegistry,
    participant: ownAccountConnected(),
    addedServices,
  });
  // Descriptors are registered LATER (before registry.load(), just above the
  // Talk runtime) so their factories can be threaded the runtime
  // deps (agentLoader, mail provider, emailAdapterRef, …) that don't exist yet
  // here. All that matters is registration precedes load()/import.

  // Every Talk channel is owned by the ConnectionRegistry, which starts each
  // transport from its grant. Only `emailSettings` is read here, for the
  // system prompt's "our own provisioned inbox address" hint (the
  // emailAdapterRef fallback below).
  const emailSettings = await settingsRepo.get<EmailSettings>("email");
  if (emailSettings?.enabled) {
    log.info("Loaded Email config from database");
  }

  const appsLog = createLogger("apps-domain");
  const romeCloudListings = createRomeCloudListingClient();
  const appBundleFetcher = createBundleFetcher();
  const artifactIdentity = {
    legacyBindings: parseLegacyArtifactBindings(
      await settingsRepo.get(ARTIFACT_LEGACY_BINDINGS_SETTING),
    ),
  };
  // Boot removal matches qualified names and legacy bindings before actions register.
  // Only the DB flag changes until the engine exists; routineEngine.start() skips paused rows.
  let deactivateRoutine: ((id: string) => Promise<void>) | undefined;
  const { catalog: appCatalog, manager: appManager } = createAppDomain({
    lockfilePath: getProfileAppsLockfilePath(),
    installedRoot: getProfileInstalledAppsDir(),
    bundleFetcher: appBundleFetcher,
    romeCloudListings,
    pauseRoutines: appRoutinePauser({
      repository: routinesRepo,
      legacyBindings: artifactIdentity.legacyBindings,
      engine: {
        deactivate: async (id) => {
          await deactivateRoutine?.(id);
        },
      },
    }),
    deleteRoutines: async (appId) => {
      const { deleted } = await routinesRepo.deleteManagedRoutines([appId]);
      for (const id of deleted) await deactivateRoutine?.(id);
    },
  });
  const appStore = createAppStoreService({ appCatalog });
  // A chat with an app that is not installed leaves every chat list until the
  // app is installed again (docs/domains/chats.md#app-chat).
  webchatRepo.hideChatsOfUninstalledApps(() => appCatalog.list().map((view) => view.appId));

  // Subscribers ordered agentLoader → actionLoader → skillCatalog →
  // artifactLoadFailures → actionRegistry → channelHook → runtimeStatus.
  const agentLoader = new AgentLoader(artifactIdentity, ROME_AGENT_TRAITS);
  const actionLoader = new ActionLoader(artifactIdentity);
  const skillCatalog = new SkillLoader(artifactIdentity);
  const actionRegistry = new ActionRegistryImpl(artifactIdentity);
  const favorService = new RomeCloudFavorService();

  // Each subscriber re-pulls from the catalog after every event. The event
  // is the wake signal; the catalog reads are the data source.
  appCatalog.subscribe(async function agentLoaderSubscriber() {
    try {
      await agentLoader.loadFromCatalog(appCatalog);
    } catch (err) {
      appsLog.warn("agent reload failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  appCatalog.subscribe(async function actionLoaderSubscriber() {
    try {
      await actionLoader.loadFromCatalog(appCatalog);
    } catch (err) {
      appsLog.warn("action loader reload failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  appCatalog.subscribe(async function skillCatalogSubscriber() {
    try {
      await skillCatalog.loadFromCatalog(appCatalog);
    } catch (err) {
      appsLog.warn("skill catalog reload failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  const artifactLoadFailureReporter = createArtifactLoadFailureReporter({
    sources: [agentLoader, actionLoader, skillCatalog],
    log: appsLog,
  });
  // Subscribes after the three loaders so it reads their reloaded failures.
  // Boot replays one refresh per installed app, so the failure list grows an
  // app at a time. The first report runs once the first-party apps converge.
  let artifactLoadFailuresBooted = false;
  appCatalog.subscribe(function artifactLoadFailureSubscriber(event) {
    if (artifactLoadFailuresBooted) artifactLoadFailureReporter.report(event.appId);
  });
  appCatalog.subscribe(async function artifactLegacyBindingsSubscriber() {
    await settingsRepo.set(ARTIFACT_LEGACY_BINDINGS_SETTING, artifactIdentity.legacyBindings);
  });
  // Migration must subscribe before appActionsSubscriber so tables exist
  // before app actions instantiate. Registering it here also covers the
  // boot path: `appManager.boot()` below fires refresh for every entry.
  appCatalog.subscribe(
    createAppDbMigrationSubscriber({
      db,
      databaseConfig: config.database,
      markBroken: (appId, code, message) => appManager.markBroken(appId, code, message),
    }),
  );
  appCatalog.subscribe(
    createRuntimeStatusSubscriber(appCatalog, {
      onError: (err) => appsLog.warn("runtime-status write failed", { error: err.message }),
    }),
  );
  // Social card image per installed web app. Registered before boot() so the
  // replay covers apps installed while the daemon was down.
  const ogHost = () => getConfiguredInstanceOrigin()?.replace(/^https?:\/\//, "") ?? null;
  const ogImageStore = createOgImageStore(undefined, ogHost);
  const ogImageSubscriber = createAppOgImageSubscriber({ store: ogImageStore, host: ogHost });
  appCatalog.subscribe(ogImageSubscriber);
  try {
    const bootResult = await appManager.boot();
    appsLog.info("AppManager.boot completed", {
      appCount: bootResult.appCount,
      sweptStaging: bootResult.sweptStaging,
      brokenApps: bootResult.brokenApps,
    });
  } catch (err) {
    appsLog.error("AppManager.boot failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Install / refresh ALL first-party apps from the packed artifacts in
  // `dist/first-party-artifacts/` (`pnpm build:apps`, folded into `pnpm build`).
  // First-party apps ship with Rome: boot installs every one of them, the
  // daemon rejects uninstalling them, and enable/disable is the only user
  // control (preserved across boot reinstalls). Then assert that every app the
  // core agents reference is in that set — a core agent pointing at an unpacked
  // app must fail boot loudly, not surface later as "unknown subagent".
  await preserveRecapOptOutAtBoot(appManager, settingsRepo);
  const firstPartyBoot = await installFirstPartyAppsAtBoot({
    appManager,
    appCatalog,
    projectRoot: getProjectRoot(),
  });
  // Uninstall deletes an app's managed routines. Apps removed before that rule
  // existed, or routines kept for an active run, are deleted here.
  try {
    const removed = await deleteRoutinesOfRemovedApps({
      repository: routinesRepo,
      readLockfileEntry: (appId) => appManager.readLockfileEntry(appId),
    });
    if (removed.deleted + removed.kept > 0) {
      appsLog.info("deleted routines of removed apps", removed);
    }
  } catch (err) {
    appsLog.warn("could not delete routines of removed apps", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const coreRequiredAppIds = await deriveCoreRequiredApps({ projectRoot: getProjectRoot() });
  assertCoreRequiredAppsPacked(coreRequiredAppIds, firstPartyBoot.firstPartyAppIds);
  appsLog.info("first-party apps converged at boot", {
    firstParty: firstPartyBoot.firstPartyAppIds,
    installed: firstPartyBoot.installed,
    reinstalled: firstPartyBoot.reinstalled,
    failed: firstPartyBoot.failed.map((failure) => failure.appId),
  });
  appsLog.info("artifact legacy bindings loaded", {
    agents: Object.keys(artifactIdentity.legacyBindings.agent).length,
    actions: Object.keys(artifactIdentity.legacyBindings.action).length,
    skills: Object.keys(artifactIdentity.legacyBindings.skill).length,
  });
  artifactLoadFailuresBooted = true;
  artifactLoadFailureReporter.report("boot");
  const sessionRepository = new DrizzleSessionRepository(db);
  // Sessions and chats saved before agent names carried their app are moved to
  // the new names, so a session is found by its agent's name as written.
  const renamedAgents = {
    sessions: sessionRepository.deprecatedRenameAgents(artifactIdentity.legacyBindings.agent),
    chats: webchatRepo.deprecatedRenameAgents(artifactIdentity.legacyBindings.agent),
  };
  if (renamedAgents.sessions + renamedAgents.chats > 0) {
    appsLog.info("old agent names renamed", renamedAgents);
  }
  // Routines saved before action names carried their app fire by the full ID.
  const renamedRoutines = await routinesRepo.deprecatedQualifyActionNames(
    artifactIdentity.legacyBindings.action,
  );
  if (renamedRoutines > 0) {
    appsLog.info("old action names on routines renamed", { routines: renamedRoutines });
  }

  // Set once the email adapter is created (further down). Lets the main-agent
  // runtime context surface Rome's own provisioned inbox address, which is read
  // live each time a system prompt is built.
  let emailAdapterRef: Pick<EmailAdapter, "getAddress"> | null = null;
  const systemPrompts = createSystemPrompts({
    sources: createPromptSources({
      // The provisioned inbox address lives on the live adapter (built from the
      // `inbox` grant); no settings fallback — the row carries pure config only.
      emailAddress: () => emailAdapterRef?.getAddress() || undefined,
      publicOrigin: () => getConfiguredInstanceOrigin() ?? undefined,
    }),
  });

  // The worker cap bounds memory, so its default follows the instance's
  // memory: the fixed 8 was tight on 4 GB and idle on 16 GB. The limit comes
  // from the same reader the memory gate uses, so the cap and the gate size
  // the instance the same way, and where the gate has no reading the cap
  // keeps the fixed default.
  const instanceMemory = readMemoryHeadroom()?.limitBytes ?? null;
  const maxWorkerProcesses = config.actionWorkerMaxProcesses ?? defaultWorkerCap(instanceMemory);
  log.info("action worker cap", {
    maxWorkers: maxWorkerProcesses,
    source: config.actionWorkerMaxProcesses === undefined ? "memory" : "env",
    instanceMemoryMB: instanceMemory === null ? null : Math.round(instanceMemory / 1_048_576),
  });
  const held = heldConnections(connectionRegistry);
  const eventSubscriptions: EventSubscriptionsRepository = new EventSubscriptionsRepository(
    db,
    (id, state, before): unknown => {
      const connection = held.all().find(({ connectionId }) => connectionId === id);
      return connection?.service === "github"
        ? keepEarlierEvents(eventSubscriptions, connection.account, state, before)
        : state;
    },
  );
  const connections = new RomeConnections({
    held,
    claimApproval: (id, { service, account, tool, args }, card) =>
      approvalsRepo.claimApprovedEffect(id, `${service}:${tool}`, hashArgs(args), {
        account,
        card: { kind: "generic", ...card },
      }),
    toolsDoubted: (service) => addedServices.refreshTools(service),
    offersCard: (kind) => connectableKinds().some((each) => each === kind),
    events: {
      store: eventSubscriptions,
      clients: connectionRegistry,
      transaction: (write) => db.transaction(write),
      publish: (event) => eventService.publishNow(event),
      listen: (topic, listener) => events.listen(topic, listener),
    },
  });
  const accountOfEvents = (eventName: string, account?: string) =>
    eventAccountFor(connections, eventName, account);
  const serviceEvents: ServiceEvents = {
    listen: (source, on) => connections.listen(source, on),
    meant: (asked) => eventMeant(held, asked),
  };
  const connectionActions = new ConnectionActions(connections);
  actionRegistry.provide(connectionActions);
  // Whether a turn reaches the devices: the team's, as on the Devices page.
  const forTeam = (turn: ToolTurn) => worksForTeam(turn.actor, dashboardAccessState);
  const deviceActions = new DeviceActions(devices, forTeam, described.nameOf);
  actionRegistry.provide(deviceActions);
  const mainTools: MainTools = {
    get: (name) => connectionActions.get(name) ?? deviceActions.get(name),
    callMs: (name) =>
      deviceActions.get(name) ? deviceActions.callMs() : connectionActions.callMs(name),
  };
  const actionEngine = new ActionEngine(
    actionRegistry,
    { executions: actionExecutionsRepo, approvals: approvalsRepo, journal: executionJournalRepo },
    {
      tracer: tracer,
      processRole: "main",
      onWorkerInterrupted: createHostWorkerRecovery(actionExecutionsRepo),
      maxWorkerProcesses,
      memoryHeadroom: readMemoryHeadroom,
      // Coordination roots run in main only when the lockfile marks their app
      // first-party; the action's own manifest is never trusted for this.
      isFirstPartyAction: (actionName) => isFirstPartyAction(appCatalog, actionName),
      mainActions: {
        has: (name) => agentToolNames.has(name) || mainTools.get(name) !== undefined,
      },
      actionWorkerFork: (entryPath, options) => fork(entryPath, [], options),
      onApprovalCreated: (approval) => sendApprovalCard(approvalCardChannels, approval),
    },
  );
  const appConnections = new AppConnectionBroker(connectionRegistry, {
    isAppActive: (appId) => {
      const view = appCatalog.get(appId);
      return isResolvedApp(view) && view.enabled;
    },
    connections,
  });
  const appConnectionCleanupLog = createLogger("app-connection-cleanup");
  const retiredAppConnectionApprovals = await retireConnectionApprovals(approvalsRepo);
  if (retiredAppConnectionApprovals > 0) {
    appConnectionCleanupLog.warn("old App connection write approvals turned down", {
      approvals: retiredAppConnectionApprovals,
    });
  }
  // The "openai" provider runs over the codex app-server JSON-RPC surface
  // (agentMessage `phase` → turnPhase + streaming deltas).
  const codexAppServerManager = new CodexAppServerManager();
  const codexAccountService = new SharedCodexAccountService(codexAppServerManager, {
    allowChatgptCredits: async () =>
      (await settingsRepo.get("aiTools.codex.allowCredits")) === true,
  });
  const claudeAccount = new ClaudeAccount({ settingsRepo });
  const modelAccounts = createModelAccounts({
    accounts: { openai: codexAccountService, anthropic: claudeAccount },
    // The first read spawns the Codex app-server, which competes with boot
    // for CPU on a small VM. It runs once Rome has started, with the warmup.
    startRefresh: false,
    log: createLogger("model-accounts"),
  });
  // Codex runs on Rome credits only while no AI account is logged in, and
  // then the credits are a provider the default can be.
  const codexLoginChoice = startCodexLoginChoice({
    accounts: modelAccounts,
    logins: codexAccountService,
    log: createLogger("codex-login"),
  });
  const stopCodexLoginChoice = () => codexLoginChoice.stop();
  // Wired once the chats' sessions exist, before Rome serves a request.
  let chatProviders: ChatProviders = {
    ready: async () => {},
    release: async () => {},
    pick: async () => {},
    beforeDefaultChange: async () => {},
    heldProvider: () => undefined,
    keep: async () => null,
    keptOn: async () => null,
    follow: async () => null,
    followingCount: async () => 0,
    autoSelection: () => null,
  };
  const defaultProviders = createDefaultProviders({
    setting: createDefaultProviderSetting(settingsRepo),
    accounts: modelAccounts,
    providers: ["anthropic", "openai"],
    creditsEnabled: () => codexLoginChoice.creditsEnabled(),
    // The last logout hands the default to credits only when they can be spent.
    creditsUsable: () => codexLoginChoice.creditsUsable(),
    // An upgrade keeps the Concierge where it runs: the provider of the model
    // Rome chose for the guardian's main chat, when it has one.
    seed: async () => {
      const chatId = await concierge.findChatId();
      const chat = chatId ? await webchatRepo.getSession(chatId) : null;
      const stored = chat?.largeModelSelection;
      if (chat?.largeModelSelectionBy !== "auto" || !isModelSelectionId(stored)) return null;
      const provider = MODEL_SELECTIONS[stored].providerId;
      return provider === "anthropic" || provider === "openai" ? provider : null;
    },
    // A change of the default keeps the chats where they are, or lets them
    // move, before any chat can run on it.
    beforeChange: (change) => chatProviders.beforeDefaultChange(change),
    log: createLogger("default-provider"),
  });
  codexLoginChoice.onCreditsChanged(() => {
    void defaultProviders.reconcile().catch(() => undefined);
  });
  const anthropicProvider = new AnthropicProvider({
    settingsRepo,
    account: claudeAccount,
    autoCompactWindowTokens: config.autoCompactWindowTokens,
  });
  const codexProvider = new CodexAppServerProvider({
    appServerManager: codexAppServerManager,
    account: codexAccountService,
    warmup: false,
    compaction: {
      subscription: config.autoCompactWindowTokens,
      apiPriced: Math.min(config.autoCompactWindowTokens, config.codexApiAutoCompactWindowTokens),
    },
    loginKind: () => codexLoginKind(codexAccountService.login(), modelAccounts.read().openai),
  });
  const cliPath = "/usr/local/bin/opencode";
  const gemini =
    config.personalGemini && existsSync(cliPath)
      ? await googlePlanCli(join(getProfileDir(), "google-plan"), cliPath)
          .then(async (cli) => {
            const pilot = createGeminiPilot(cli);
            await pilot
              .restore()
              .catch(() =>
                createLogger("google-plan").warn("OpenCode account check failed; sign in to retry"),
              );
            return pilot;
          })
          .catch(() => {
            createLogger("google-plan").warn("OpenCode account check unavailable");
            return undefined;
          })
      : undefined;
  const modelResolver = createModelResolver({
    accounts: modelAccounts,
    providers: [anthropicProvider, codexProvider, ...(gemini ? [gemini.provider] : [])],
    openCodeModels: gemini?.models,
    tierModels: createTierModelsSetting(settingsRepo),
    codexLogins: codexAccountService,
    defaults: defaultProviders,
    log: createLogger("model-resolver"),
  });
  const conversationTitleGenerator = createConversationTitleGenerator(modelResolver);
  const lifecycleAppRuntimeServices: RomeAppRuntimeServices = {
    catalog: appCatalog,
    db,
    actionEngine,
    routinesRepo,
    repositories: appRuntimeRepositories,
    favorService,
    appConnections,
  };
  // Read on each hook load, so the `agentRunner` filled in below counts too.
  lifecycleAppRuntimeServices.forApp = deprecatedPortsFor(lifecycleAppRuntimeServices);
  const appTurnHooks = new AppTurnHooks({ appRuntimeServices: lifecycleAppRuntimeServices });
  // Rome's own listeners hear each turn before the app hooks do.
  const turnListeners = new TurnListeners(appTurnHooks);
  // Turn-middleware onion. Shares the same app-runtime services as the
  // app lifecycle hooks (the `agentRunner` field is filled in below, before
  // any hook is loaded), so a scripted-conversation middleware can summon real
  // agents and reach its own app DB.
  const turnMiddleware = new AppTurnMiddleware({
    appRuntimeServices: lifecycleAppRuntimeServices,
  });
  const appStartedDispatcher = createAppStartedDispatcher({
    appRuntimeServices: lifecycleAppRuntimeServices,
  });

  // A routine from before routines recorded their creator acts for its
  // chat's owner, as its fires did then.
  const legacyActorOf = (routine: Pick<Routine, "args">) =>
    legacyRoutineActor(routine, {
      db,
      ownerOfChat: (chatId) => ownerOfChat((id) => webchatRepo.getSession(id), chatId),
    });
  // Retries failed actions once after 30s.
  const routineEngine = new RoutineEngine(
    routinesRepo,
    routineRunsRepo,
    actionEngine,
    30_000,
    systemClock,
    legacyActorOf,
  );
  deactivateRoutine = (id) => routineEngine.deactivate(id);
  keepOnlyAccount = (tx, added) =>
    nameOnlyAccount(
      {
        held,
        channels: channelRecords,
        routines: routinesRepo,
        engine: routineEngine,
        actions: actionRegistry,
      },
      tx,
      added,
    );
  const scheduleTriggerProvider = new ScheduleTriggerProvider(routinesRepo, () =>
    resolveGuardianTimezone(settingsRepo),
  );
  routineEngine.registerProvider("schedule", scheduleTriggerProvider);

  const eventCatalog: EventCatalog = {
    search: async (query, limit) => searchEventCatalog(connections.events(), query, limit),
  };

  // Events (data plane): apps publish into it via the `events.publish` RPC;
  // each event is kept once and handed to listeners, such as event-bus
  // routines, at most once.
  const events = new Events(db);
  routineEngine.registerProvider(
    "event-bus",
    new EventBusTriggerProvider(events, routinesRepo, serviceEvents),
  );

  // Manual triggers never fire on their own — they only run via runNow(). The
  // provider exists so the trigger type has a registered home (passes the API's
  // hasProvider check) and shows as active.
  routineEngine.registerProvider("manual", new ManualTriggerProvider());

  // App-facing coordinators: the single implementation each event/app-lifecycle
  // action depends on. The same instances back both the in-process action path
  // (injected into appActionDeps) and the WorkerRPC handlers, so a worker's
  // proxy and a main-process call resolve to identical behavior.
  // Where `defer` finds an event it names: the source of a service of Rome's own, or an app
  // that declares it in app.yaml (`eventSources`) and subscribes to it.
  const eventSources = new EventSources({
    listSources: () =>
      appCatalog
        .listResolved()
        .flatMap((app) =>
          (app.manifest.eventSources ?? []).map((source) => ({ ...source, appId: app.appId })),
        ),
    meant: serviceEvents.meant,
    eventAccountFor: accountOfEvents,
  });
  const mailSubscriptions = new MailSubscriptions(events);
  const eventService = new EventService(events);
  const chatSettings = new ChatSettingsService({
    repository: new ChatSettingsRepository(db, chatsWired),
    connections: connectionRegistry,
    channelOf,
    channels: () => builtChannels,
    listAgents: () => agentLoader.list().map((agent) => agent.name),
    onChanged: async ({ ref, actor, fields, reset }) => {
      await eventService.publish({
        name: "conversation-settings.changed",
        source: "conversation-settings",
        payload: legacyChatIdSettingsChange({ ref, actor, fields, reset }),
      });
    },
  });
  const appLifecycle = new AppLifecycleService(appManager, appCatalog, db, {
    bundleFetcher: appBundleFetcher,
  });

  // Graceful upgrades: owns the consent countdown (hub + timers, main-process
  // only) and runs the nightly probe + Rome Cloud-relayed cutover. The
  // `system:system_upgrade` action reaches it directly here and over WorkerRPC from a
  // worker; the API routes mount the hub for SSE status + the now/defer verbs.
  const systemUpgradeService = new SystemUpgradeService({
    countdownMs: config.systemUpgradeCountdownMinutes * 60_000,
    // Rome Cloud upgrades only the instances it provisioned, which are the ones
    // with a slug. Read live, so an adopted slug counts without a restart.
    isEnabled: () => resolveInstanceSlug() !== undefined,
  });

  const capabilityDiscovery = new CapabilityDiscovery(config.cdpAutomationEnabled);
  try {
    await capabilityDiscovery.start();
  } catch (err) {
    log.warn("capability discovery failed to start (non-fatal)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const agentTurnStreamRegistry = createAgentTurnStreamRegistry();
  const chatTurns = createChatTurns();
  const recordedSessions = new AgentRecordedSessions(sessionRecords);
  const subagentCalls = createSubagentCalls({
    recorded: recordedSessions,
    turnLog: subagentTurnLog(webchatRepo),
    liveTurns: subagentLiveTurns(agentTurnStreamRegistry),
  });
  const chatStop: ChatStopHandler = (input) =>
    stopActiveConversationTurn(input, {
      chatTurns,
      sessions: { turn: (id) => agentSessionManager.turn(id) },
    });
  const romeCloudAccess = (): RomeCloudAccess | null => {
    const credentialId = instanceCredentialId();
    const origin = getRomeCloudOrigin();
    return credentialId && origin ? { credentialId, bearer: cloudBearer, origin } : null;
  };
  const romeCreditsImages = createRomeCreditsImageProvider({ caller: romeCloudAccess });
  const usageAttribution = new UsageAttributionResolver(
    {
      getSession: (id) => webchatRepo.getSession(id),
      rootSession: (id) => rootSession(recordedSessions, id),
      getExecution: async (id) => {
        const row = await actionExecutionsRepo.findById(id);
        return row
          ? {
              initiator: row.initiator,
              actor: (row.actor ?? null) as SessionActor | null,
              rootExecutionId: row.rootExecutionId,
            }
          : null;
      },
      // A retried fire runs under a new root with no routine run, so it falls
      // back to the routine's trigger.
      getRoutineFiredBy: async ({ rootExecutionId, routineName }) =>
        (await routineRunsRepo.findFiredBy(rootExecutionId)) ??
        (await routinesRepo.findTriggerTypeByName(routineName)),
    },
    createUsageAppDirectory({ agentLoader, actionRegistry, appCatalog }),
  );
  const usageRecorder = new UsageRecorder({
    outbox: usageOutboxRepo,
    attribution: usageAttribution,
    credential: () => {
      const cloudAccess = romeCloudAccess();
      return cloudAccess ? credentialFingerprint(cloudAccess.credentialId) : null;
    },
  });
  // Speech credentials for voice conversation mode. Only the speaker source
  // asks for one, when a conversation starts. At boot this reports the usage
  // of speech sessions an earlier run left, if any.
  const speechCredentials = createRomeCloudSpeechCredentials({
    romeCloud: romeCloudAccess,
    settings: settingsRepo,
    usage: usageRecorder,
  });
  void speechCredentials.report();
  // Real push sender in the main process (holds the durable instance token);
  // the worker injects NotifyServiceProxy and the WorkerRpcServer below routes
  // `notify.send` back to this same instance. The Concierge pushes through it too.
  const notifyClient = new NotifyClient();
  // A chat private to one person rings them when a turn that acts for no one notifies.
  const privateOwnerOfChat = async (chatId: string) =>
    privateOwnerOf(await webchatRepo.getSession(chatId));
  // Whether a turn reaches the guardian's personal data.
  const guardianOwn = (turn: ToolTurn) => reachesGuardianOwn(turn, privateOwnerOfChat);
  // Concierge (rome-os/rome#1344). Its backend turns run through the runner
  // created below, by the time any turn finishes. The API layer attaches the
  // dashboard it runs task chats on.
  // The chats the guardian's phone app holds open, from the live-events socket;
  // the Concierge does not push what it says in one of them.
  const phoneWatching = new PhoneWatching();
  // Whether the guardian is at a web dashboard, from the same socket; while
  // they are, the Concierge pushes nothing to the phone.
  const dashboardActivity = new DashboardActivity();
  const ownerTimezone = (owner: ConciergeOwner) => timezoneOfOwner(settingsRepo, owner);
  // Each task's repeating schedule. A run acts in its owner's zone.
  const taskSchedules = new TaskSchedules({
    routines: routinesRepo,
    routineEngine,
    timezoneOf: ownerTimezone,
    // As the schedule trigger resolves a floating schedule's zone.
    floatingZone: () => resolveGuardianTimezone(settingsRepo),
    ownerOf: async (taskId) => (await conciergeTasksRepo.getWithChat(taskId))?.owner ?? null,
  });
  const conciergeTasksRepo = new ConciergeTasksRepository(db);
  // The connection behind a channel, for what its app offers that no
  // channel port carries: typing by the dashboard's rule, and reactions.
  const connectionOfChannel = (channel: string) => {
    const id = channelRecords.byId(channel)?.connectionId;
    return id ? connectionRegistry.all().find((connection) => connection.id === id) : undefined;
  };
  const workingFeatureOf = <F extends MessagingFeature>(channel: string, feature: F) => {
    const connection = connectionOfChannel(channel);
    return connection ? workingFeature(messaging, connection, feature) : null;
  };
  // What the Concierge says in a chat on a connection goes to the platform
  // through the chat's speaker, which records it.
  const sayAsConcierge = async (
    chat: { id: string; channel: string },
    { text, replyTo, turnId }: { text: string; replyTo?: string; turnId?: string },
  ): Promise<string> => {
    const channel = channels.find((candidate) => candidate.name === chat.channel);
    if (!channel) throw new Error(`Channel "${chat.channel}" cannot send`);
    const say = (quoting: string | undefined) =>
      chatsWired.replies.send(
        chat.id,
        channel,
        { text, ...(quoting ? { replyTo: { key: quoting } } : {}) },
        { ...(turnId ? { turnId } : {}), agent: CONCIERGE_AGENT_ID },
      );
    let said: Awaited<ReturnType<typeof say>>;
    try {
      said = await say(replyTo);
    } catch (error) {
      // A platform that cannot quote that message takes it unquoted.
      if (!replyTo || !isSendRefused(error) || error.reason !== "reply_unaddressable") {
        throw error;
      }
      said = await say(undefined);
    }
    if (!said) throw new Error("This chat stands nowhere a message can be said.");
    return said.sent;
  };
  const concierge: ConciergeService = new ConciergeService({
    codexLogin: () => codexAccountService.login(),
    skillCatalog,
    settingsRepo,
    chatMemory: createChatMemory(),
    // Checks a device folder a topic chat's Settings add as a working folder.
    devices,
    // What an app chat tells the Concierge about its app.
    describeApp: (appId) => describeApp(appCatalog, appId),
    reactInChat: async (chat, messageId, emoji) => {
      const reactions = workingFeatureOf(chat.channel, "reactions");
      if (!reactions) throw new Error("This chat's account takes no reaction.");
      await settled(reactions.add(chat.threadId as ChatId, messageId, emoji));
    },
    // The Concierge's tools are its session's setup, which an outage must not
    // change: an account that is down answers as it does while it works, and a
    // channel with no account counts as taking a reaction.
    takesReaction: (channel) => {
      const connection = connectionOfChannel(channel);
      if (!connection) return true;
      return messaging.feature(messaging.accountOf(connection), "reactions") !== null;
    },
    // A status names a message by the platform's id; a reply quotes it by its
    // key where the chat's speaker stands.
    replyKeyOf: (chatId, platformMessageId) =>
      chatsWired.speakerMessages.keyInSession(chatId, platformMessageId),
    sayInChat: (chat, message) => sayAsConcierge(chat, message),
    // Who answers a chat on a connection, as Rome routes it: the
    // account's agent (a task started there reports there when it is the
    // Concierge).
    channelAgentOf: byChannel(channelRecords, accountAgentResolver(accountAgents, agentLoader)),
    channelAccountOf: (channel) => {
      const record = channelRecords.byId(channel);
      return record
        ? {
            platform: record.platform,
            connectionKind: record.connectionKind,
            connected: record.connectionId !== null,
          }
        : null;
    },
    directMessageNames: (chatIds) => directMessageNames(db, chatIds),
    owners: createConciergeOwners({
      settingsRepo,
      visitorProfiles: new VisitorProfilesRepository(db),
      guardianSeat: async () =>
        (
          await db
            .select({ email: guardianAuth.email, avatarUrl: guardianAuth.avatarUrl })
            .from(guardianAuth)
            .limit(1)
        )[0],
    }),
    webchatRepo,
    sessionRepository,
    accounts: modelAccounts,
    defaults: defaultProviders,
    held: (chatId) => chatProviders.heldProvider(webchatSessionKey(chatId)) !== undefined,
    // Read at each call: chatProviders is built further down.
    chatProviders: {
      keep: (chatId, provider) => chatProviders.keep(chatId, provider),
      heldProvider: (key) => chatProviders.heldProvider(key),
      release: (chatId) => chatProviders.release(chatId),
    },
    // Task chats are read from Chats, where their lines are now said.
    messages: chatsTaskChatMessages(db),
    agentSessionManager: { find: (continuityKey) => agentSessionManager.find(continuityKey) },
    // Created before the routine engine runs any wake-up, which it reads.
    checks: new TaskChecks({
      routines: routinesRepo,
      routineEngine,
      schedules: taskSchedules,
      // A schedule names only its task: the chat it reports to comes from the row.
      placeOf: async (taskId) => {
        const found = await conciergeTasksRepo.getWithChat(taskId);
        return found ? { chatId: found.conciergeChat.id, owner: found.owner } : null;
      },
    }),
    schedules: taskSchedules,
    tasks: new ConciergeTasks(conciergeTasksRepo, config.conciergeTaskWaitExpiryMinutes * 60_000),
    approvals: approvalsRepo,
    runBackendTurn: (params, options) => backendTurnRunner.runAndReport(params, options),
    notify: notifyClient,
    phoneWatching,
    dashboardActivity,
  });
  // A chat on a connection shows a message's status as the account's own
  // reaction on it, since the platform draws none (docs/domains/chats.md#status).
  const connectionStatus = new ConnectionStatusMarks({
    chatOf: (chatId) => concierge.connectionChat(chatId),
    add: async (chat, messageKey, emoji) => {
      const reactions = workingFeatureOf(chat.channel, "reactions");
      if (!reactions) return false;
      await settled(reactions.add(chat.threadId as ChatId, messageKey, emoji));
      return true;
    },
    remove: async (chat, messageKey, emoji) => {
      const reactions = workingFeatureOf(chat.channel, "reactions");
      if (reactions) await settled(reactions.remove(chat.threadId as ChatId, messageKey, emoji));
    },
    // The status names the message by the platform's id; a reply quotes it
    // by its key where the chat's speaker stands.
    say: async (chat, messageKey, text) => {
      const replyTo = chatsWired.speakerMessages.keyInSession(chat.id, messageKey) ?? undefined;
      await sayAsConcierge(chat, { text, ...(replyTo ? { replyTo } : {}) });
    },
  });
  concierge.onMessageStatus((event) => {
    void connectionStatus.statusChanged(event.sessionId, event.messageId, event.status);
  });
  const channelSurface: ChannelSurfaces = (channel) => {
    if (channel === WEBCHAT_CHANNEL) return WEBCHAT_SURFACE;
    return talks(connectionKindOfChannel(channel)) ? MESSAGING_CHANNEL_SURFACE : null;
  };
  // Who the commits each turn makes name: the member who asked, when they
  // showed their GitHub account, else Rome; the guardian keeps this Rome's own
  // identity (docs/adrs/commit-author-follows-who-asked.md).
  const commitCreditWired = commitCredit({
    root: join(getProfileDir(), "git-identity"),
    accounts: githubAccounts(db, accountProfilesRepo),
    choices: commitCreditChoices(settingsRepo),
    cloud: romeCloudGitHubLink(),
    origin: () => getConfiguredInstanceOrigin() ?? null,
    personOfAccount: async (accountId) => {
      const email = (await new VisitorProfilesRepository(db).getMany([accountId])).get(
        accountId,
      )?.email;
      return email ? ((await visitorPerson(db, email))?.id ?? null) : null;
    },
    participants: async (runtimeSessionId, turnId) => {
      const people: string[] = [];
      for (const sender of webchatRepo.getRuntimeTurnPromptSenders(runtimeSessionId, turnId)) {
        const actor = await actorOfOwner(db, sender);
        const id = actor && (await sessionPerson(db, actor));
        if (id) people.push(id);
      }
      return people;
    },
    nameOf: async (personId) => (await createIdentity(db).person(personId))?.name ?? null,
    hasMembers: async () =>
      (await createAccess(db).members()).some((member) => member.role !== "guardian"),
    member: async () => {
      const personId = await ownBrowserPerson(db, await currentSessionActor());
      if (!personId) return null;
      return (await createAccess(db).roleOf(personId)) === "guardian" ? null : personId;
    },
    requester: requestRomeCloudAccount,
    cardWorkStopped: async (widgetId) => {
      const message = await webchatRepo.widgetMessage(widgetId);
      if (!message) return true;
      return !!(await concierge.deps.tasks.repo.findBySession(message.chatId))?.stoppedAt;
    },
  });
  const openingFor = sessionOpeningFor({
    channelSurface,
    connectionKindOfChannel,
    gitConfigFor: commitCreditWired.gitConfigFor,
  });
  const turnTiers = drizzleTurnTiers(db);
  const agentSessionManager = createSessions(
    {
      agentLoader,
      sessionRepository,
      // Rome credits are the instance's choice: while they run, every chat runs on them.
      onRomeCredits: () =>
        runsOnRomeCredits(defaultProviders.current(), defaultProviders.signedIn()),
      // A conversation the guardian left on a provider when the default changed stays there.
      heldProvider: (key) => chatProviders.heldProvider(key),
      // The tier each turn ran at, which its retries and reminders read.
      turnTiers,
      // A turn with limited tools still reads the files sent in its own chat.
      chatAttachmentDir: (thread) =>
        thread?.channel && thread.threadId
          ? chatAttachmentDirectory(thread.channel, thread.threadId)
          : undefined,
      systemPrompts,
      modelResolver,
      networkMcpServers: () => capabilityDiscovery.getCdpMcpServers(),
      skillCatalog,
      turnLifecycle: inOneHookChain(turnListeners),
      readAnswerShape,
      // Catch-up reads what was said where the session stands from Chats,
      // and nothing in a chat whose channel hands the agent every message.
      promptFacts: chatPromptFacts({
        facts: chatsWired.links,
        messages: chatsWired.messages,
        labels: chatsWired.labels,
        channelOfChat: (chatId) => webchatRepo.channelOfChat(chatId),
        channelSurface,
        // A new session reads the chat's latest messages from where the chat
        // lives, and only from a platform that answers them live, bounded at
        // `until`. A store a personal account syncs, such as WhatsApp's, also
        // holds what the guardian said before Rome was connected, and refuses
        // `until` (app-host/accounts-service.ts), so it reads none.
        latest: (place, { limit, until, olderThan, newerThan }) =>
          channelsService.query(place.channel, {
            chatId: place.threadId as ChatId,
            until,
            ...(olderThan === undefined ? {} : { olderThan }),
            ...(newerThan === undefined ? {} : { newerThan }),
            limit,
          }),
      }),
      subagentCalls,
      subagentSessions: (manager, parentLink, inherited) =>
        subagentSessions(manager, parentLink, webchatRepo, inherited),
      turnMiddleware,
      turnActs: commitCreditWired.turnActs,
      forkToolEnv: commitCreditWired.forkToolEnv,
      sessionSettings: new ChatSessionSettings({
        webchatRepo,
        follow: (saved) =>
          followingSelection(
            saved,
            defaultProviders.current(),
            modelAccounts.read().openai?.account,
          ),
      }),
      chatInstructions: taskChatInstructions({ webchatRepo }),
      ownAccountName: ownAccountNames(connectionRegistry),
      // Rome is the dashboard's platform (docs/domains/chats.md).
      platformOfChannel: (channel) => {
        const platform = platformOfChannel(channel);
        return platform === "webchat" ? "dashboard" : platform;
      },
      sessionTracing: romeSessionTracing,
      turnUsage: new TurnUsageReporter({ usage: usageRecorder, apps: appCatalog }),
      folders: agentFolders(),
      log: createLogger("agent-session"),
      ...romeToolPorts({
        actionRegistry,
        actionEngine,
        offeredTo: (name, turn) => deviceActions.offeredTo(name, turn),
        connectedServiceOf: (name, thread) =>
          connectionActions.connectedServiceOf(name) ??
          deviceActions.connectedServiceOf(name, thread),
        webchatRepo,
        eventSources,
        eventAccountFor: accountOfEvents,
        eventMeant: serviceEvents.meant,
        sessionTools: (context) => buildConciergeTools(concierge, context),
        commitCreditTools: (context) => commitCreditWired.tools(context),
        taskOwner: async (taskId) =>
          (await concierge.deps.tasks.repo.get(taskId))?.ownerKey ?? null,
        // A repeating check fires in its owner's zone, as their task schedules
        // do: the guardian's follows their zone, another owner's stays put.
        repeatZone: async (ownerKey) => {
          const owner = ownerKey ?? GUARDIAN_OWNER;
          return { tzid: await ownerTimezone(owner), floating: owner === GUARDIAN_OWNER };
        },
        devices: { described: described.current, now: () => Effect.runPromise(devices.list()) },
        guardianLanguage: async () => {
          const stored = await settingsRepo.get(GUARDIAN_LANGUAGE_SETTING_KEY);
          return typeof stored === "string" ? stored : null;
        },
        connected: (kind) =>
          connectionRegistry.find(kind).some((connection) => connection.state() !== null),
        kindState: (kind) => {
          const states = connectionRegistry.find(kind).map((connection) => connection.state());
          if (states.includes("broken")) return "broken";
          return states.includes("working") ? "working" : null;
        },
      }),
      // A session an approval waits to resume mid-turn stays until it ends.
      heldMidTurn: (sessionId) => approvalsRepo.holdsSession(sessionId),
      // A thread reads which chat it is in, whom it serves and the open
      // workspace again only when they change.
      stickyHeaders: STICKY_HEADERS,
      // The Concierge and the main agent open each turn with the services
      // Rome is connected to, read from Rome's own records and the
      // Composio services as last read: a hint for planning, read again by
      // the thread only when it changes.
      turnHeaders: async ({ agentName, romeSessionId, inConversation, steered, limited }) => {
        const isConcierge = agentName === CONCIERGE_AGENT_ID || agentName === "concierge";
        const readsInstance = !steered && !limited && (isConcierge || isCoreMainAgentId(agentName));
        const connections =
          readsInstance && inConversation
            ? await readConnectionsHeader({
                connections: async () => [
                  ...(await registryServices(
                    connectionRegistry,
                    (id) => held.all().find(({ connectionId }) => connectionId === id),
                    (id) => channelRecords.byConnection(id),
                    githubShellUse(connectionRegistry.all()),
                  )),
                  ...(await notConnectedServices(
                    connectionRegistry,
                    (kind) =>
                      offersKind(connectionRegistry, kind) &&
                      canStartConnecting(connectionRegistry, kind) &&
                      kindOffered(kind),
                  )),
                ],
                connectorServices: () => {
                  const services = concierge.hasFollowing
                    ? concierge.following.connectedServices?.()
                    : undefined;
                  if (services === undefined) return [];
                  return (
                    services?.map((service) => ({
                      kind: service.service,
                      label: service.label,
                      state: service.state ?? "broken",
                      connector: true,
                    })) ?? null
                  );
                },
              })
            : null;
        // Both read the same list of apps, and so does a run no conversation
        // holds, such as one an app or a routine starts: no system prompt
        // names an app.
        const apps = readsInstance ? installedAppsBlock(appCatalog.listResolved()) : null;
        // A Concierge chat's every turn and its tasks' open with the chat's
        // memory, one Rome starts itself, such as a wake-up, included, and so
        // does what is steered into one.
        const memory = inConversation
          ? await concierge.memoryHeader(agentName, romeSessionId).catch(() => null)
          : null;
        return joinHeaders([connections, apps, memory]);
      },
      // A renewal whose agent asks for it starts from a handoff (Concierge chats).
      handoffs: createRenewalHandoffs({
        timeoutMs: config.sessionHandoffTimeoutSeconds * 1_000,
        contextLimitTokens: config.sessionHandoffContextTokens,
        hardContextLimitTokens: Math.max(
          config.sessionHandoffHardContextTokens,
          config.sessionHandoffContextTokens,
        ),
        fallbackTimeoutMs: config.sessionHandoffFallbackTimeoutSeconds * 1_000,
        modelResolver,
        page: async (chatId, limit, before) => {
          const page = await webchatRepo.getMessagesPage(chatId, {
            limit,
            before: before as MessagePageCursor | undefined,
          });
          const said = page.rows.flatMap((row) => (row.role === "trace" ? [] : [row.id]));
          const [actors, accounts] = await Promise.all([
            webchatRepo.getUserMessageActors(
              chatId,
              page.rows.flatMap((row) => (row.role === "user" ? [row.id] : [])),
            ),
            webchatRepo.getMessageAccounts(chatId, said),
          ]);
          // A chat on a connection names each sender as the agent reads them
          // there, never the guardian for everyone.
          const who = await chatsWired.labels.whoOf([...accounts.values()]);
          const rows = page.rows.map((row) => {
            const account = accounts.get(row.id);
            const label = account ? who.get(account) : undefined;
            return { ...row, actor: actors.get(row.id), ...(label ? { who: label } : {}) };
          });
          return { rows, next: page.nextCursor };
        },
        openTasks: (chatId) => conciergeOpenTasks(concierge, chatId),
        tidying: (chatId, work) => concierge.activity?.tidying(chatId, work) ?? work(),
      }),
    },
    { keepAliveAcrossTurns: true, idleTtlMs: 15_000 },
  );
  chatProviders = createChatProviders({
    webchatRepo,
    accounts: modelAccounts,
    settings: settingsRepo,
    currentDefault: () => defaultProviders.current(),
    ranSince: (since) => sessionRepository.continuityKeysSince(since),
    selectModel: (chatId, agentName, selection) =>
      agentSessionManager
        .find({ agentName: agentName ?? "main", channelThreadKey: webchatSessionKey(chatId) })
        ?.selectModel(selection),
    lastModel: async (chatId, agentName) => {
      const agent = agentLoader.find(agentName ?? "main")?.name ?? agentName ?? "main";
      const session = await sessionRepository.current(webchatSessionKey(chatId), agent);
      return session?.provider && session.model
        ? { providerId: session.provider, model: session.model }
        : null;
    },
    agentTier: (agentName) => agentLoader.find(agentName ?? "main")?.definition.tier,
    romeModel: (chat) => concierge.romeModel(chat),
    forgetModel: async (chatId, agentName) => {
      const key = { agentName: agentName ?? "main", channelThreadKey: webchatSessionKey(chatId) };
      const live = agentSessionManager.find(key);
      if (live?.forgetModel) return live.forgetModel();
      const agent = agentLoader.find(agentName ?? "main")?.name ?? agentName ?? "main";
      const stored = await sessionRepository.current(key.channelThreadKey, agent);
      if (!stored?.model) return;
      stored.forgetModel();
      await sessionRepository.save(stored);
    },
  });
  await chatProviders.ready();
  const actionWorkerCoordinator = new ActionWorkerCoordinator(actionEngine);
  actionEngine.setActionWorkerCoordinator(actionWorkerCoordinator);
  const chatResetPolicy: ChatResetPolicy = async (chat) =>
    (await chatSettings.get(chat)).effective.session.reset;
  // Whether an agent's text stays private: the Concierge's does everywhere,
  // and it speaks through `say` (docs/architecture/concierge.md).
  const isTextPrivate = (agentName: string) => {
    const agent = agentLoader.find(agentName);
    return (
      agent !== undefined &&
      resolveAgentPolicy({ name: agent.localName, policy: agent.definition.policy }).finalText ===
        "private"
    );
  };
  // A Concierge turn in a chat on a connection opens with that chat's
  // settings, and runs the model Rome chose for it, as a dashboard Concierge
  // chat's turns do.
  const conciergeConnectionOpening: TurnOpening = async ({ agentName, romeSessionId, channel }) =>
    channel && channel !== WEBCHAT_CHANNEL && isConciergeAgent(agentName)
      ? concierge.connectionTurnSetup(romeSessionId)
      : null;
  const agentSessionBridge = new AgentSessionBridge(
    agentSessionManager,
    webchatRepo,
    actionWorkerCoordinator,
    agentTurnStreamRegistry,
    undefined,
    { lines: chatsWired.speakerMessages, links: chatsWired.links, replies: chatsWired.replies },
    chatResetPolicy,
    openingFor,
    (chat, turn) => chatTurns.start(chat, turn),
    observeTurnWith(
      // A connected chat's typing indicator, by the dashboard's typing-dots rule.
      connectionTyping({
        typingOf: (channel) => {
          const typing = workingFeatureOf(channel, "typing");
          return typing && ((chatId) => settled(typing.show(chatId as ChatId)));
        },
      }),
      // The status of the message a Concierge turn there works on.
      (turn) => concierge.observeConnectionTurn(turn),
    ),
    isTextPrivate,
    conciergeConnectionOpening,
    // A Concierge turn there that could not open fails its message.
    (turn) => concierge.connectionTurnUnopened(turn),
  );
  actionEngine.setAgentSessionBridge(agentSessionBridge);

  const agentRunner = new AgentRunner(
    agentSessionManager,
    agentLoader,
    webchatRepo,
    agentTurnStreamRegistry,
    actionRegistry,
    { lines: chatsWired.speakerMessages, links: chatsWired.links, replies: chatsWired.replies },
    chatResetPolicy,
    openingFor,
    conciergeConnectionOpening,
  );
  lifecycleAppRuntimeServices.agentRunner = agentRunner;

  const skillReviewInterval = Number(process.env.SKILL_REVIEW_INTERVAL ?? 10);
  if (skillReviewInterval > 0) {
    turnListeners.listen({
      ended: (event) => {
        if (
          isCoreMainAgentId(event.turn.agentName) &&
          event.metrics.toolCallCount >= skillReviewInterval &&
          !event.metrics.skillWritten
        ) {
          // No person asked for the review, so it runs outside the finished
          // turn's request scope and carries no actor.
          withoutSessionActor(() =>
            actionEngine.run("dream:skill_review", {}, { initiator: SKILL_REVIEW_INITIATOR }),
          ).catch((err) => {
            log.warn("skill review failed", { error: String(err) });
          });
        }
      },
    });
  }

  // The single owner of system-initiated turns: runs a turn in a session and
  // delivers the reply to its channel (defer), and owns the webchat runtime for
  // every backend session task (approvals run their action trace + continuation
  // through it too). The webchat runtime it needs for SSE delivery is created by
  // the API layer, so it's bound after the fact (setWebchatRuntime).
  // A system-initiated continuation (defer resume, approval resume, timer) fires
  // on a fresh stack that never carried the session's project dir. Re-derive it
  // from the webchat session's project so the resumed turn runs where its SDK
  // transcript lives (stored per cwd); non-webchat threads return undefined and
  // keep the default-dir fallback. Shared by both the backend-turn orchestrator
  // and the approval handler — the two continuation entry points.
  const resolveContinuationWorkingDir = (channel: string, threadId: string) =>
    resolveWebchatContinuationWorkingDir(channel, threadId, webchatRepo);

  const backendTurnRunner = createBackendTurnRunner({
    resolveTurn: (params) => concierge.resolveTurn(params),
    beforeTurn: ({ threadId }) => concierge.followDefault(threadId),
    agentRunner,
    // `channels` is built once every descriptor is registered, further down;
    // no backend turn runs before boot completes.
    channel: (name) => channels.find((channel) => channel.name === name) ?? null,
    resolveWorkingDir: resolveContinuationWorkingDir,
    resolveDeviceFolder: (channel, threadId) =>
      resolveWebchatContinuationDeviceFolder(channel, threadId, webchatRepo),
    chats: appRuntimeRepositories.chats!,
    replies: chatsWired.replies,
    isTextPrivate,
  });

  // A provider that cannot run shows a card in the chat, and for unattended
  // chats one notice per incident in the Concierge main chat. Nothing moves a
  // chat to another provider on its own.
  const selectChatModel = (chatId: string, agentName: string | null, selection: string | null) => {
    if (selection !== null && !isModelSelectionId(selection)) return;
    agentSessionManager
      .find({ agentName: agentName ?? "main", channelThreadKey: webchatSessionKey(chatId) })
      ?.selectModel(selection);
  };
  const providerFailures = createProviderFailures({
    models: modelResolver,
    accounts: modelAccounts,
    defaults: defaultProviders,
    chats: chatProviders,
    swapModel: (chatId, agentName, failure) =>
      concierge.switchForModelLimit(chatId, failure, agentName),
    creditsUsable: () => codexLoginChoice.creditsUsable(),
    held: (chatId) => chatProviders.heldProvider(webchatSessionKey(chatId)) !== undefined,
    // A recovery turn acts for whom its failed turn did, as a continuation
    // does; a turn with no message on record acts for the chat's owner.
    actorOf: async (chatId, failedTurn) => {
      const turn = failedTurn ? { sessionId: chatId, turnId: failedTurn } : null;
      if (turn && webchatRepo.getTurnPromptSenders(turn).length > 0)
        return continuationActor(db, webchatRepo, turn);
      const chat = await webchatRepo.getSession(chatId);
      return chat ? actorOfOwner(db, conciergeOwnerOf(chat)) : undefined;
    },
    severalPeopleOf: (chatId, failedTurn) =>
      continuationHasSeveralPeople(webchatRepo, { sessionId: chatId, turnId: failedTurn }),
    // A newer message in the chat answers instead of a card's resumed turn.
    movedOnSince: (chatId, since) => webchatRepo.chatMovedOnSince(chatId, since),
    // A card still the chat's newest message is rewritten in place on a repeat refusal.
    newestMessageId: async (chatId) => {
      const { rows } = await webchatRepo.getMessagesPage(chatId, { limit: 1 });
      return rows.filter((row) => row.role !== "trace").at(-1)?.id ?? null;
    },
    // A quota card promises only what the usage-limit continuation will do.
    continuesAfterLimit: (chatId, until) =>
      usageLimitContinuationTakes(webchatRepo, chatId, Date.parse(until), modelAccounts.read()),
    selectModel: selectChatModel,
    canonicalAgent: (agentName) => agentLoader.find(agentName)?.name ?? agentName,
    webchatRepo,
    settings: settingsRepo,
    mainChatId: (owner) => concierge.findChatId(owner),
    // A refused send names the agent as the chat does ("main"), its session
    // by the canonical id ("core:main").
    runtimeOf: async (chatId, agentName) =>
      (
        await sessionRepository.current(
          webchatSessionKey(chatId),
          agentLoader.find(agentName)?.name ?? agentName,
        )
      )?.id ??
      // A chat whose first turn never ran has no session yet: open it as
      // its first message would have.
      (await concierge.dashboard.chats.openSession(chatId).catch(() => null)),
    runner: backendTurnRunner,
    notify: {
      send: ({ owner, ...content }) => {
        const recipient = recipientOf(owner);
        return notifyClient.send({ ...content, ...(recipient === undefined ? {} : { recipient }) });
      },
    },
  });
  const stopProviderFailureTurns = turnListeners.listen({
    // A live session refused on its model before the turn began: the same
    // card as a send refused before any session opened.
    couldNotStart: (event) => {
      const thread = event.turn.threadContext;
      const code = event.failure?.code;
      if (event.turn.parent || thread?.channel !== "webchat" || !thread.threadId) return;
      if (
        code !== "model_provider_unavailable" &&
        code !== "no_model_provider_available" &&
        code !== "model_unavailable"
      )
        return;
      void providerFailures
        .failed(
          {
            chatId: thread.threadId,
            agentName: event.turn.agentName,
            sessionId: event.turn.sessionId,
            turnId: event.turn.turnId,
            failure: {
              kind: "resolution",
              payload: {
                error: event.error,
                code,
                ...(event.failure?.provider
                  ? { provider: event.failure.provider as "anthropic" | "openai" }
                  : {}),
                ...(event.failure?.reason ? { reason: event.failure.reason } : {}),
                ...(event.failure?.usageLimitUntil
                  ? { usageLimitUntil: event.failure.usageLimitUntil }
                  : {}),
              } as ModelResolutionErrorPayload,
            },
          },
          { final: true },
        )
        .catch((error: unknown) =>
          log.warn("provider failure handling failed", { error: String(error) }),
        );
    },
    ended: (event) => {
      const thread = event.turn.threadContext;
      if (event.turn.parent || thread?.channel !== "webchat" || !thread.threadId) return;
      if (event.status === "completed") {
        // Only a turn that answered a request, not a system or backend turn,
        // supersedes a recovery still waiting to run. In a task chat the
        // request is the Concierge's.
        const answers = webchatRepo.turnAnswersRequest({
          sessionId: thread.threadId,
          turnId: event.turn.turnId,
        });
        void providerFailures.succeeded(thread.threadId, answers).catch(() => undefined);
        return;
      }
      // A turn that did not run to its end leaves its recovery unfinished.
      if (event.status === "interrupted" || event.status === "stopped") {
        providerFailures.interrupted(thread.threadId);
      }
      if (event.status !== "error" || !event.output.failure) return;
      void providerFailures
        .failed({
          chatId: thread.threadId,
          agentName: event.turn.agentName,
          sessionId: event.turn.sessionId,
          turnId: event.turn.turnId,
          failure: { kind: "turn", failure: event.output.failure },
        })
        .catch((error: unknown) =>
          log.warn("provider failure handling failed", { error: String(error) }),
        );
    },
  });

  const newMail = new NewMail({
    connections,
    followed: () => following.followedNow(),
    mailboxes: connectionRegistry,
    held,
    watched: (id) => eventSubscriptions.syncStateOf(id) !== null,
    relayUrl: () => relayDepositUrl(),
  });
  connectionRegistry.onClientChange(() => newMail.changed());
  const formerGithubUrls = githubFormerUrls({
    store: new GithubWebhooks(db),
    connections,
    claimMailbox: () => mailboxClaims.claim(),
    publish: (event) => eventService.publishNow(event),
  });
  const githubEvents = githubSubscriptions({
    connections,
    subscriptions: () => eventSubscriptions.subscriptionsTo("github"),
    mailboxUrl: () => relayDepositUrl(),
  });
  registerGithubWatchActions(actionRegistry, githubEvents);
  // Where Rome's GitHub App is installed and what it waits on, read by the
  // Connections page and by agents alike.
  const readGithubAppInstall = githubAppInstall({
    gatewayUrl: config.githubGatewayUrl,
    registry: connectionRegistry,
    connections,
    accountOf: (id) => held.all().find((each) => each.connectionId === id)?.account,
  });
  // Services through Composio, reached through Rome Cloud's Composio gateway.
  const composioConnections = new ComposioConnections(composioGateway(config.composioGatewayUrl));
  registerComposioAction(actionRegistry, composioConnections);
  registerShowFileAction(actionRegistry);
  registerPersonalDataActions(actionRegistry, {
    personalData: personalDataRepo,
    guardianTimeZone: () => resolveGuardianTimezone(settingsRepo),
    devices,
    guardianOwn,
  });
  const romeNode = createRomeNodeService();
  const deviceToolDeps = { devices, romeNode, actions: deviceActions, forTeam };
  registerOlderDeviceActions(actionRegistry, deviceToolDeps);
  registerTaskRunAction(actionRegistry, concierge);
  registerAgentTools(actionRegistry, {
    // The Routines page's records, and the rules a changed routine meets as a new one does.
    routines: {
      routines: routinesRepo,
      engine: routineEngine,
      routineRuns: routineRunsRepo,
      actionExecutions: actionExecutionsRepo,
      actionRegistry,
      agentRunner,
      resolveOneOffDate: (trigger: Trigger) =>
        resolveOneOffDate(trigger, () => resolveGuardianTimezone(settingsRepo)),
      hasTriggerType: (type) => routineEngine.hasProvider(type),
      eventAccountFor: accountOfEvents,
      serviceEvents,
      isTaskChat: async (chatId) => isTaskChat(await webchatRepo.getSession(chatId)),
    },
    devices: deviceToolDeps,
    // The projection `GET /connections` serves, and the Connections page's disconnect.
    connections: {
      connections: () =>
        listConnectionViews({
          connectionRegistry,
          setupManager,
          db,
          githubAppInstall: readGithubAppInstall,
        }),
      messaging,
      registry: connectionRegistry,
      setups: setupManager,
      // connectionKinds is made later in main, before any turn calls a tool.
      // Async, so a call made before then rejects, and read_connections
      // survives it.
      communities: async () => communities({ db, connectionKinds }),
      trust: createAccess(db),
    },
    // The copy of this instance's telemetry that every Rome process writes.
    telemetry: { telemetryPath: join(getProfileDir(), LOCAL_TELEMETRY_FILE) },
  });
  const agentNameEvents = registerAgentNameAction(actionRegistry, { settingsRepo });
  // Voice conversations in progress follow a voice or speed picked during them.
  const speakingChanges = createSpeakingChanges();
  registerCallVoiceAction(actionRegistry, { settingsRepo, changes: speakingChanges });
  // The messages the stopped process left open settle before any turn runs.
  const settledMarks = await settleMarksAfterRestart(
    concierge.deps.tasks.repo,
    webchatRepo,
    endedTurns,
  );
  if (settledMarks > 0) {
    log.warn("Settled the messages a stopped Rome process left open", {
      messages: settledMarks,
    });
  }
  startConciergeEvents(concierge, turnListeners, {
    // What the Concierge's own retry or model move could not get past shows a card.
    unrecovered: (failed) =>
      providerFailures.failed(
        { ...failed, failure: { kind: "turn", failure: failed.failure } },
        { final: true },
      ),
  });
  // What Rome posts once an account is connected: a device's capabilities
  // as its report turns them on, Rome's own kinds as their grants land.
  connectionIntros = new ConnectionIntros({
    service: concierge,
    following: () => {
      try {
        return concierge.following;
      } catch {
        return null;
      }
    },
    settings: settingsRepo,
    reach: {
      kind: "github_app",
      isNothing: async (connectionId) => {
        const conn = connectionRegistry.find("github_app").find(({ id }) => id === connectionId);
        if (conn?.state() !== "working") return true;
        const { installations } = await readGithubAppInstall(connectionId);
        return installations === null ? null : installations === 0;
      },
    },
    stillConnected: ({ kind, connectionId }) =>
      // One being disconnected is still listed, with no state.
      connectionRegistry
        .find(kind)
        .some((conn) => conn.id === connectionId && conn.state() !== null),
  });
  const briefs = await prepareConciergeBriefs(concierge, {
    settings: settingsRepo,
    routines: routinesRepo,
    routineRuns: routineRunsRepo,
    engine: routineEngine,
    actions: actionRegistry,
    repository: new ConciergeBriefsRepository(db),
    mail: new ConciergeFollowItemsRepository(db),
    mailboxes: () => pullSourcesOf(connectionRegistry),
    pull: async (connectionId) => pullOf(connectionRegistry, connectionId),
    timezone: ownerTimezone,
    connections: () =>
      listConnectionViews({
        connectionRegistry,
        setupManager,
        db,
        githubAppInstall: readGithubAppInstall,
      }),
    calendar: async (context) =>
      collectBriefCalendar(personalDataRepo, {
        ...context,
        timeZone: context.timeZone ?? (await ownerTimezone(context.owner)),
      }),
    stoppedChats: () => providerFailures.cards(),
  });
  registerMailActions(actionRegistry, connectionRegistry);
  registerPullActions(actionRegistry, connectionRegistry);
  const following = startFollowing(concierge, {
    timezoneMoved: async (owner, timezone) => {
      await taskSchedules.rezone(owner, timezone);
      await briefs.rezone(owner, timezone);
    },
    settings: settingsRepo,
    items: new ConciergeFollowItemsRepository(db),
    agentRunner,
    triageRecord: webchatRepo,
  });
  following.store.onChange(
    () =>
      void newMail
        .followsChanged()
        .catch((error: unknown) => log.warn("change of follows not taken up", { error })),
  );
  const collecting = { connections: connectionRegistry, following };
  mailSubscriptions.register((event) => collectMail(collecting, event));
  const watchSources = createWatchSources(() => newMail.sources());
  const serviceFollows = startServiceFollows(concierge, following, {
    sources: watchSources,
    refreshed: createMailDefaults({
      settings: settingsRepo,
      sources: watchSources,
      briefs: briefs.schedules,
      service: concierge,
      executions: actionExecutionsRepo,
      connectedAt: (connectionId) =>
        connectionRegistry.all().find(({ id }) => id === connectionId)?.createdAt,
    }),
    composio: createComposioServices({
      services: COMPOSIO_SERVICES,
      accounts: () => composioConnections.accounts(),
      // The Connector app connects them and calls them for agents.
      usable: () => {
        const connector = appCatalog.get("connector");
        return isResolvedApp(connector) && connector.enabled;
      },
    }),
    actions: actionRegistry,
    // The same projection `GET /connections` serves, so both read one model.
    connections: () =>
      listConnectionViews({
        connectionRegistry,
        setupManager,
        db,
        githubAppInstall: readGithubAppInstall,
      }),
  });
  mailCollectionChanged = () => {
    // Mail that waited for the connection is asked for again now.
    mailSubscriptions.retryNow();
    void serviceFollows
      .refresh()
      .catch((error: unknown) => log.warn("mailbox change not taken up", { error }));
  };
  connectionRegistry.onUnlocked("act", ({ id }) => {
    if (mailToOpen.delete(id)) mailCollectionChanged();
  });

  await briefs.apply();

  const approvalHandler = new ApprovalHandler(
    approvalsRepo,
    executionJournalRepo,
    actionEngine,
    agentRunner,
    backendTurnRunner,
    resolveContinuationWorkingDir,
    // An approved action, and the turn it resumes, act for whoever's turn asked.
    executionRequester(actionExecutionsRepo),
  );
  // A task chat's approvals are turned down when its wait runs out, or when
  // its task is stopped, archived or deleted.
  concierge.attachApprovalExpiry((chatId, turnDown) =>
    turnDownApprovals({ approvals: approvalsRepo, handler: approvalHandler }, chatId, turnDown),
  );

  // Learn whether this boot's release version differs from the last completed
  // boot's — the dashboard reads the result via /api/build-info. The stored
  // version is committed after "Rome started" below.
  const bootVersionReport = await reportBootVersion(settingsRepo, getBuildInfo());
  const feedbackClient = new FeedbackClient({
    diagnostics: () =>
      assembleDiagnosticBundle({ settingsRepo, channelsService, appCatalog, bootVersionReport }),
    agentReportsEnabled: async () => (await settingsRepo.get(AGENT_REPORTS_ENABLED_KEY)) !== false,
  });
  const cloudProfileClient = new CloudProfileClient(() => proveIdentity());
  const resolveArtifactReference = createArtifactReferenceResolver({
    canonicalAgentName: (name) => requireAgent(agentLoader, name).name,
    actionRegistry,
  });
  // What apps get of the chat settings, with the chat ids an app built for
  // SDK 0.7 reads.
  const appChatSettings = legacyChatIdSettings(chatSettings);
  const wakeGateFor = wakeGateLoader({
    chatSettings: (chat) => appChatSettings.get(chat),
    policies: () => policiesRepo.findAll(),
    connectionKindOf: connectionKindOfChannel,
  });
  // Only the Concierge writes in a Concierge chat. An app's action sending
  // there, as a task chat's agent or a routine may, wakes the Concierge with
  // a quiet system turn instead (docs/architecture/concierge.md).
  const intoConciergeChat = conciergeChatGuard({
    isConciergeChat: async (chatId) => isConciergeChat(await webchatRepo.getSession(chatId)),
    senderOf: async (agentName) =>
      (agentName
        ? await resolveAutomatedSender({ agentLoader, appCatalog, settingsRepo }, agentName)
        : null) ?? { sourceType: null, name: null },
    runSystemTurn: (chatId, prompt, options) => concierge.runSystemTurn(chatId, prompt, options),
  });
  // Only a task chat's own turns write in it. A routine's or an app's send
  // there would start no turn, so nobody would hear of it.
  const isTaskChatId = async (chatId: string) => isTaskChat(await webchatRepo.getSession(chatId));
  const intoTaskChat = taskChatSendGuard(isTaskChatId);
  // Built on the service, not spread from it, so the removed members still
  // answer with their migration message.
  const appChannelsService = Object.create(channelsService) as ChannelsService;
  Object.defineProperty(appChannelsService, "send", {
    value: async (...[target, chatId, message]: Parameters<ChannelsService["send"]>) => {
      const context = actionExecutionContext.getStore();
      await intoTaskChat(target, chatId, context?.channelContext);
      return (
        (await intoConciergeChat(target, chatId, message, context?.agentName)) ??
        channelsService.send(target, chatId, message)
      );
    },
  });
  const routineCreation = routineCreationService({
    routinesRepo,
    routineEngine,
    actionRegistry,
    agentRunner,
    resolveOneOffDate: (trigger: Trigger) =>
      resolveOneOffDate(trigger, () => resolveGuardianTimezone(settingsRepo)),
    hasTriggerType: (type) => routineEngine.hasProvider(type),
    eventAccountFor: accountOfEvents,
    serviceEvents,
    isTaskChat: isTaskChatId,
  });
  const appActionDeps = {
    agentRunner,
    routineCreation,
    resolveOneOffDate: (trigger: Trigger) =>
      resolveOneOffDate(trigger, () => resolveGuardianTimezone(settingsRepo)),
    resolveArtifactReference,
    channelsService: legacyChatIdChannelsService(appChannelsService),
    chatSettings: appChatSettings,
    // Apps built before the chat rename read `conversationSettings`.
    conversationSettings: appChatSettings,
    capabilityDiscovery,
    sentinelLogRepo,
    approvalsRepo,
    policyEngine: deprecatedPolicyEngine({
      policies: () => policiesRepo.findAll(),
      connectionKindOf: connectionKindOfChannel,
    }),
    wakeGateFor,
    routinesRepo,
    routineEngine,
    // Real coordinators in the main process; workers inject the matching proxies
    // (see worker-runtime.ts) so the event/app-lifecycle actions are
    // process-agnostic — they never branch on where they run.
    eventBus: eventService,
    eventCatalog,
    appStore,
    appManager: appLifecycle,
    // Real service in the main process; the worker injects SystemUpgradeServiceProxy
    // so the routine-fired `system:system_upgrade` action reaches the same hub either way.
    systemUpgrade: systemUpgradeService,
    // Inbound email entry point. Resolved per call (the email channel can be
    // enabled at runtime) so `system:email_inbound` reaches the live port whether it
    // runs in the main process or a worker (where it gets the RPC proxy instead).
    emailInbound: {
      async ingest(rawBody: string, signature: string): Promise<EmailInboundResult> {
        const email = emailConnection(connectionRegistry, channelOf);
        if (!email) return { status: "skipped", reason: "channel_inactive" };
        return (await connectionRegistry.ingest(email.id, {
          rawBody,
          signature,
        })) as EmailInboundResult;
      },
    },
    actionEngine,
    actionRegistry,
    emitAgentMessage,
    resolveProfilePath: resolveProfileMemoryPath,
    // The `system:resume_session` action's orchestrator. Real runner in main;
    // the worker gets a BackendTurnRunnerProxy.
    backendTurnRunner,
    // Real push sender in main, to the person the calling chat serves; the
    // worker gets a NotifyServiceProxy.
    notify: callerNotifyService(notifyClient, privateOwnerOfChat),
    // Image generation capability: provider-neutral registry the generate_image
    // action consumes. The guardian's ChatGPT login comes first, and its report
    // reads the same model accounts the model resolver gates on. Rome credits
    // pay when that login cannot.
    imageGeneration: createImageGenerationService({
      providers: [
        createCodexImageGenerationProvider({
          agentRunner,
          getCodexReport: () => modelAccounts.read().openai,
        }),
        romeCreditsImages,
      ],
    }),
  };
  const hostExecution = new HostExecutionService({
    socketPath: config.hostExecutionSocket,
    enabled: config.hostExecutionEnabled,
  });
  // Importing every app action module costs seconds of CPU on a small VM, and
  // boot needs only their schemas. A warm-pool VM boots once before a claim, so
  // the claim boot finds every schema here, and so does the boot after an
  // upgrade that leaves the app-runtime SDK alone.
  const appActionSchemaCache = await AppActionSchemaCache.load(
    getProfileAppActionSchemaCachePath(),
    await appActionSchemaCacheScope(),
  );
  const appActionReload = await registerAppActions(
    actionLoader,
    actionRegistry,
    appCatalog,
    appActionDeps,
    {
      db,
      actionEngine,
      routinesRepo,
      repositories: appRuntimeRepositories,
      favorService,
      appConnections,
      hostExecution,
      feedback: feedbackClient,
      cloudProfile: cloudProfileClient,
      agentNames: agentNameResolver,
    },
    { schemaCache: appActionSchemaCache },
  );

  appCatalog.subscribe(
    createAppActionsSubscriber(
      actionLoader,
      actionRegistry,
      appCatalog,
      appActionDeps,
      {
        db,
        actionEngine,
        routinesRepo,
        repositories: appRuntimeRepositories,
        favorService,
        appConnections,
        hostExecution,
        feedback: feedbackClient,
        cloudProfile: cloudProfileClient,
        agentNames: agentNameResolver,
      },
      undefined,
      appActionSchemaCache,
    ),
  );
  const favorRequirementSync = new FavorRequirementSync({
    favorService,
    appCatalog,
    actionCatalog: actionRegistry,
    log: appsLog,
  });
  appCatalog.subscribe(async function favorActionRequirementsSubscriber(event) {
    await favorRequirementSync.sync(event.appId);
  });
  // Boot does not wait: each app costs a Rome Cloud round trip, and Rome Cloud
  // still holds the requirements the previous boot sent.
  void favorRequirementSync.syncAll();

  // Webhook relay drainer: hold a persistent WS to the Cloudflare relay,
  // replaying buffered webhooks into a local app handler in-process via the
  // app-api dispatcher. The stored `relay` setting is
  // the runtime source of truth; the RELAY_DRAIN_* env vars only seed it on the
  // first boot where it's absent (provisioning injection). Once set, the
  // dashboard owns it and env never overrides it. The drainer stamps
  // RELAY_DRAINED_HEADER so the target handler accepts a buffered-late delivery
  // (the public edge strips that header).
  if (config.relay && !(await settingsRepo.get(RELAY_SETTING_KEY))) {
    await settingsRepo.set(RELAY_SETTING_KEY, {
      drainUrl: sanitizeDrainUrl(config.relay.drainUrl),
      drainKey: config.relay.drainKey,
      depositUrl: deriveDepositUrl(config.relay.drainUrl),
    } satisfies RelayDrainSetting);
  }
  // Rome's Slack app deposits into this mailbox too, so while it runs the
  // mailbox is drained even when no installed app takes its webhooks; a
  // webhook drained with no app to take it is then dropped
  // (relay/mailbox-claims.ts). Claims come once receiving starts, which is after
  // the drainer exists, so the reload is bound below.
  let refreshRelayDrains: () => void = () => {};
  const mailboxClaims = new MailboxClaims(() => refreshRelayDrains());
  const resolveDrains = (): Promise<RelayDrain[]> =>
    resolveRelayDrains(settingsRepo, appCatalog, mailboxClaims);
  const relayDrains = await resolveDrains();
  const relayDispatcher = new AppApiDispatcher(appCatalog, {
    db,
    actionEngine,
    routinesRepo,
    repositories: appRuntimeRepositories,
    favorService,
    appConnections,
  });
  // Each kind of connection gets its requests through Connections' receiver
  // for the kind (connections/mailbox.ts). On the mailbox's URL with no name,
  // a request's headers say which kind it is for.
  const slackSetupHolds = new SetupHolds();
  const mailboxReceivers = new Map<string, Receiver>([
    [SLACK_APP_KIND, kindReceiver(connectionRegistry, SLACK_APP_KIND, { setups: slackSetupHolds })],
    [DISCORD_APP_KIND, kindReceiver(connectionRegistry, DISCORD_APP_KIND)],
    [
      LINE_KIND,
      kindReceiver(connectionRegistry, LINE_KIND, {
        holderOf: accountHolder(connectionsRepository, connectionRegistry, LINE_KIND),
      }),
    ],
    ["github_app", formerGithubUrls],
  ]);
  /** What takes GitHub's requests, for a webhook made before the kinds had URLs of their own: the
   *  Connector's path, or the bare mailbox with a header. It posts there until something
   *  subscribes to it again. */
  const formerWatchReceiver = ({
    path,
    headers,
  }: Pick<MailboxRequest, "path" | "headers">): Receiver | undefined =>
    (
      path.length === 0
        ? headerOf(headers, GITHUB_EVENT_HEADER) !== undefined
        : path.length === 1 && path[0] === "github"
    )
      ? formerGithubUrls
      : undefined;
  const routeByHeaders: DeliverFn = async (drain, event, signal) => {
    const kind = isSlackFrame(event.headers)
      ? SLACK_APP_KIND
      : isDiscordFrame(event.headers)
        ? DISCORD_APP_KIND
        : null;
    const receiver = kind
      ? mailboxReceivers.get(kind)
      : formerWatchReceiver({ path: [], headers: event.headers });
    if (receiver) return statusOfAnswer(await receiver.receive(mailboxRequest(event, []), signal));
    if (!drain.targetAppId) {
      log.warn("relay webhook rejected: no installed app takes it");
      return { status: 400 };
    }
    const res = await relayDispatcher.dispatch(
      drain.targetAppId,
      buildRelayReplayRequest(drain, event),
    );
    return { status: res.status, retryAfter: res.headers.get("retry-after") };
  };
  // A request to a named URL goes to the owner the name gives
  // (relay/router.ts).
  const relayDrainer = new RelayDrainer(
    relayDrains,
    routeByUrl({
      byHeaders: routeByHeaders,
      kinds: mailboxReceivers,
      app: (appId) => {
        const app = appMailboxReceiver(appCatalog, relayDispatcher, appId);
        if (appId !== EVENT_PUBLISHER) return app;
        return {
          receive: async (request, signal) => {
            const receiver = formerWatchReceiver(request) ?? app;
            return receiver ? receiver.receive(request, signal) : "rejected";
          },
        };
      },
    }),
  );

  const runtimeStatusFailures = createRuntimeStatusFailureTracker(appCatalog);
  let runtimeAppStatus = buildRuntimeStatusEntries(appCatalog);
  const refreshRuntimeAppStatus = () => {
    runtimeAppStatus = runtimeStatusFailures.entries();
    return runtimeAppStatus;
  };
  const markAppFailed = (source: string, appId: string, error: string) => {
    runtimeStatusFailures.markFailed(source, appId, error);
    refreshRuntimeAppStatus();
  };
  if (appActionReload.failed.length > 0) {
    log.warn("some app actions failed to initialize at startup", {
      failed: appActionReload.failed,
    });
    for (const failure of appActionReload.failed) {
      markAppFailed(
        `app-action:${failure.ownerId}:${failure.error}`,
        failure.ownerId,
        failure.error,
      );
    }
  }
  // App hooks discovered from the catalog share one load+report+subscribe
  // ritual: (re)load on startup, on every catalog change (install/uninstall),
  // and on an app-keys change (the reload picks up the new environment), clear
  // this kind's prior failures, surface new ones as runtime status, and
  // persist status on change. Each kind differs only in its loader and the
  // failure-source key it stamps. An empty chain is a pure passthrough.
  const registerCatalogHookLoad = async <F extends { appId: string; error: string }>(opts: {
    sourcePrefix: string;
    warnMessage: string;
    load: () => Promise<F[]>;
    failureSource: (failure: F) => string;
  }): Promise<(source: "catalog-change" | "app-keys-change") => Promise<void>> => {
    const run = async (source: "startup" | "catalog-change" | "app-keys-change") => {
      const failures = await opts.load();
      runtimeStatusFailures.clearSources((failureSource) =>
        failureSource.startsWith(`${opts.sourcePrefix}:`),
      );
      if (failures.length > 0) {
        log.warn(opts.warnMessage, { source, failures });
        for (const failure of failures) {
          markAppFailed(opts.failureSource(failure), failure.appId, failure.error);
        }
      }
      if (source !== "startup") {
        try {
          await writeAppRuntimeStatus(refreshRuntimeAppStatus());
        } catch (err) {
          log.warn(`failed to persist ${opts.sourcePrefix} runtime status`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    await run("startup");
    const subscriber = async () => {
      await run("catalog-change");
    };
    Object.defineProperty(subscriber, "name", { value: `${opts.sourcePrefix}HookSubscriber` });
    appCatalog.subscribe(subscriber);
    return run;
  };

  const reloadLifecycleHooks = await registerCatalogHookLoad({
    sourcePrefix: "lifecycle",
    warnMessage: "some agent lifecycle hooks failed to initialize",
    load: () => appTurnHooks.loadFromCatalog(appCatalog),
    failureSource: (failure) => `lifecycle:${failure.hookName}:${failure.path}`,
  });

  // Turn-middleware artifacts load alongside the lifecycle hooks.
  const reloadTurnMiddlewareHooks = await registerCatalogHookLoad({
    sourcePrefix: "turn-middleware",
    warnMessage: "some turn-middleware hooks failed to initialize",
    load: () => turnMiddleware.loadFromCatalog(appCatalog),
    failureSource: (failure) => `turn-middleware:${failure.path}`,
  });

  // Loads now so load failures join this boot's runtime status. Calls wait
  // for `appStartedDispatcher.open()` below. An app-keys change does not
  // reload it: the hook runs once per app start, not once per environment.
  await registerCatalogHookLoad({
    sourcePrefix: "app-started",
    warnMessage: "some app-started hooks failed to initialize",
    load: () => appStartedDispatcher.reconcile(appCatalog),
    failureSource: (failure) => `app-started:${failure.path}`,
  });
  // After every subscriber, wherever it registers: a hook that runs an action
  // must reach a worker forked after `actionWorkerWarmPoolInvalidator`.
  appCatalog.onSettled(function appStartedFlush() {
    appStartedDispatcher.flush(appCatalog);
  });

  // NO channel adapter is constructed here. Every Talk channel
  // (telegram, whatsapp, discord, feishu, email, telegram_user)
  // is a ConnectionDescriptor and exposes its provider-neutral Talk capability
  // to the channel ports. Webchat is Rome's own channel, built above.
  //
  // Register every built-in descriptor now (before load()/import), threading the
  // runtime deps the factories need from here where the repos/adapters exist.
  const accountAgentOf = accountAgentResolver(accountAgents, agentLoader);
  // A hook names the account a message arrived on, or its channel on a host
  // that predates accounts.
  const channelAgentOf = byChannel(channelRecords, accountAgentOf);
  const hookAgentOf = byAccount(accounts, accountAgentOf, channelAgentOf);
  const { RomeCloudMailProvider } = await import("./connections/kinds/email/rome-cloud-mail.js");
  const mailProvider = new RomeCloudMailProvider();
  // The Slack accounts people connect in Settings → Team.
  const teamSlackAccounts = slackAccounts(db, accountProfilesRepo);
  const slackAppCloud = romeCloudSlackApp(config.slackGatewayUrl);
  /** The URL outside services post to this instance's relay mailbox. */
  const relayDepositUrl = async (): Promise<string | null> => {
    const relay = await settingsRepo.get<Partial<RelayDrainSetting>>(RELAY_SETTING_KEY);
    return typeof relay?.depositUrl === "string" && relay.depositUrl ? relay.depositUrl : null;
  };
  /** An owner's endpoint in the mailbox, which routes by URL (relay/router.ts). */
  const endpointUrl = (owner: string) => async () => {
    const depositUrl = await relayDepositUrl();
    return depositUrl ? endpointOf(depositUrl, owner) : null;
  };
  const postedEvents = new PostedEvents({
    mailboxUrl: relayDepositUrl,
    claimMailbox: () => mailboxClaims.claim(),
    connectionsTo: (service) =>
      held.all().flatMap((each) => (each.service === service ? each.connectionId : [])),
    hasSyncState: (connectionId) => eventSubscriptions.syncStateOf(connectionId) !== null,
    wantedBeside: (kind, id) =>
      held
        .all()
        .filter((each) => each.kind === kind && each.connectionId !== id)
        .flatMap((each) => connections.wantedOf(each)),
    cloudSecret: () => cloudSecretOf(db),
  });
  for (const { service } of MAILBOXES)
    mailboxReceivers.set(service, postedEvents.receiver(service));
  mailboxReceivers.set("github", githubReceiver(formerGithubUrls, postedEvents.receiver("github")));
  keepGithubShellCopies(connectionRegistry, connectionsRepository);
  registerBuiltinConnections(connectionRegistry, {
    postedEvents,
    gatewayUrls: {
      google: config.googleGatewayUrl,
      microsoft: config.microsoftGatewayUrl,
      github_app: config.githubGatewayUrl,
    },
    // Rome's own Slack app: the Slack gateway Worker holds the app and its
    // tokens, Rome Cloud signs the link that adds it, and its events arrive
    // in this instance's own relay mailbox (drained below).
    slackApp: {
      api: createSlackAppWebApi(config.slackGatewayUrl),
      cloud: slackAppCloud,
      readBack: readBack.messages,
      accountLinked: (link) => teamSlackAccounts.linked(link),
      depositUrl: endpointUrl(SLACK_APP_KIND),
      claimMailbox: () => mailboxClaims.claim(),
      // A setup's hold ends with the setup; frames held behind it then reach
      // its connection or are dropped.
      holdSlackFrames: () => slackSetupHolds.hold(),
    },
    settingsRepo,
    chatSettings,
    whatsAppSyncSinkOf: (accountId) =>
      refreshingAfter(
        whatsAppStoreRepo.mirrorOf(accountId),
        ["upsertContacts", "upsertChats"],
        refreshWhatsAppProfiles,
      ),
    // A Discord bot's slash commands read and change its chats' rules.
    discordCommandsOf: (connectionId) =>
      entrance.commands(
        "discord",
        chatCommands({
          connectionId,
          service: "discord",
          settings: chatSettings,
          chatStop,
          listAgents: () => agentLoader.list().map((agent) => agent.name),
          hasAgent: (name) => agentLoader.find(name) !== undefined,
          accountAgent: () => accountAgentOf(connectionId) ?? null,
        }),
      ),
    mailProvider,
    // Keep the system prompt's "our own inbox address" ref pointed at the
    // current email epoch (birth, relock/re-authorize, Disconnected rebuild).
    onEmailAdapterBuilt: (adapter) => {
      emailAdapterRef = adapter;
    },
    // The Rome Cloud-OAuth grant setups (github/slack/google) read/write the
    // oauth_pending_attempts table for the begin-redirect + return-leg redeem.
    db,
  });
  // The Discord accounts people connect in Settings → Team.
  const teamDiscordAccounts = discordAccounts(db, accountProfilesRepo);
  // The kinds of connection laid out under connections/kinds/. Leaving a kind
  // out is deleting its line.
  const connectionKinds: KindMount[] = [
    feishu({
      chatSettings,
      pressed: (presser, answer) => entrance.press(presser, (by) => answer(settingsKindOf(by))),
      listAgents: () => agentLoader.list().map((agent) => agent.name),
      accountAgentOf: (connectionId) => accountAgentOf(connectionId) ?? null,
      hasAgent: (name) => agentLoader.find(name) !== undefined,
    }),
    discordApp({
      cloud: romeCloudDiscordApp(),
      depositUrl: endpointUrl(DISCORD_APP_KIND),
      nameOf: async (userId) =>
        (await createIdentity(db).personOf({ platform: "discord", accountId: userId }))?.name ??
        undefined,
      requester: requestRomeCloudAccount,
      isOn: () =>
        connectionRegistry
          .all()
          .some((connection) => connection.connectionKind === DISCORD_APP_KIND),
      isTrusted: (installationId) => createAccess(db).isTrusted(installationId),
      // A server Rome is removed from here is listened to again if it comes back.
      serverRemoved: async (serverId) => {
        for (const connection of connectionRegistry.find(DISCORD_APP_KIND))
          unheardSpaces.remove({ account: messaging.accountOf(connection), id: serverId });
      },
      person: async () => ownBrowserPerson(db, await currentSessionActor()),
      accountLinked: (link) => teamDiscordAccounts.linked(link),
      accounts: {
        of: (personId) => teamDiscordAccounts.of(personId),
        teamNames: () => teamDiscordAccounts.byEmail([...dashboardAccessState.cloudEmails()]),
        guardian: async () => {
          const personId = await guardianPerson(db);
          return personId ? teamDiscordAccounts.of(personId) : null;
        },
        unlinked: (personId, userId) => teamDiscordAccounts.unlinked(personId, userId),
      },
    }),
    slackAppTeam({
      cloud: slackAppCloud,
      requester: requestRomeCloudAccount,
      connected: async () =>
        new Set(
          (await connectionRegistry.grantsOf(SLACK_APP_KIND)).map(({ profile }) => profile.teamId),
        ),
      isTrusted: (installationId) => createAccess(db).isTrusted(installationId),
      person: async () => ownBrowserPerson(db, await currentSessionActor()),
      accounts: {
        of: (personId, teamId) => teamSlackAccounts.of(personId, teamId),
        teamNames: (teamId) =>
          teamSlackAccounts.byEmail([...dashboardAccessState.cloudEmails()], teamId),
        guardian: async (teamId) => {
          const personId = await guardianPerson(db);
          return personId ? teamSlackAccounts.of(personId, teamId) : null;
        },
        unlinked: (personId, teamId) => teamSlackAccounts.unlinked(personId, teamId),
      },
    }),
    line({
      webhookUrl: endpointUrl(LINE_KIND),
      claimMailbox: () => mailboxClaims.claim(),
      apiUrl: config.lineApiUrl,
    }),
    linkedin({
      grants: () => connectionRegistry.grantsOf("linkedin"),
      syncSinkOf: (accountId) =>
        refreshingAfter(
          linkedInStoreRepo.mirrorOf(accountId),
          [
            "replaceThreadParticipantMembership",
            "upsertParticipantProfile",
            "backfillParticipantsFromMessages",
          ],
          refreshLinkedInProfiles,
        ),
      minIntervalMs: config.linkedinPollMinMinutes * 60_000,
      maxIntervalMs: config.linkedinPollMaxMinutes * 60_000,
    }),
  ];
  for (const kind of connectionKinds) {
    if (kind.descriptor) connectionRegistry.register(kind.descriptor);
  }
  addedServices.registerAll();
  // A delivery settles once Chats has the message on record (MessagingClient.receive).
  // The recorder is built from the channels below, so the ports reach it
  // through this late binding; before it exists, nothing is recorded, and a
  // delivery counts as accepted once handed over.
  let recorderOfDeliveries: Pick<InboundRecording, "accepted"> | undefined;
  const accepted: ConnectionPortsDeps["accepted"] = (channel, ref) =>
    recorderOfDeliveries?.accepted(channel, ref) ?? Promise.resolve();
  const portsDeps: ConnectionPortsDeps = {
    registry: connectionRegistry,
    messaging,
    arrivals: arrivals(messaging, channelOf),
    admit,
    entry: entryOf,
    channelOf,
    accountOf: (connectionId) => accounts.accountOf(connectionId),
    heard: (message) => accountProfiles.heard(message),
    accepted,
  };
  // Built after every descriptor is registered: each connection kind with a Talk backs
  // its channel's send and inbound ports.
  const channels = channelList({
    db,
    whatsAppAccounts,
    linkedInAccounts,
    connections: portsDeps,
    connectionAccounts: {
      [AGENTS_KIND]: agentsAccounts(listedAgents),
    },
    laterChannels: channelRecords
      .all()
      // A released channel waits for `joinLaterChannel` to see a Connection
      // take it, so boot builds none. One whose account the boot pass removes
      // below is still built, and lists as unsendable until the next boot.
      .filter(
        (record) =>
          record.id !== record.connectionKind &&
          record.connectionId !== null &&
          talks(record.connectionKind),
      )
      .map((record) => ({ name: record.id, connectionKind: record.connectionKind })),
    own: [webchat],
    readBack,
  });
  builtChannels = channels;
  recordedChannels.push(...chatsWired.recordedSends(channels));
  const accountNames = createAccountNames({
    channels,
    sentinelLogRepo,
    platformOfChannel,
    profiles: accountProfiles,
  });

  // The channel-message hook hears every channel through these, so each
  // inbound message it handles is traced and logged once.
  // What the hook sends on them goes through its speaker's chat adapter and is
  // recorded in Chats.
  const hookChannels = legacyChatIdChannels(
    chatsWired.recordedSends(withInboundSpans(channels, "channel-message")),
  );
  // Every message the channels deliver is put on record in its chat before the
  // hook hears it (docs/domains/participation.md#wake). It records through the
  // hook's channels, so the hook's trace covers recording as well.
  const inboundRecorder = inboundRecording(
    {
      chats: chatsWired.chats,
      messages: chatsWired.messages,
      events: chatsEvents,
      adapters: chatsWired.adapters,
      // Recorded before its MessageSaid is raised, so held out of catch-up
      // from its record until Agents, MessageSaid's first listener, has
      // taken its own hold, which it does synchronously.
      hold: (messageId) => {
        chatsWired.links.wakeUndecided(messageId);
        return () => chatsWired.links.wakeDecided(messageId);
      },
      onRecord: unknownSenders({
        heardForMs: HEARD_FOR_MS,
        tell: answerUnknownSenders({
          registry: connectionRegistry,
          messaging,
          publicOrigin: () => getConfiguredInstanceOrigin(),
          connectsOnTeam: (connectionKind) =>
            connectionKind === DISCORD_APP_KIND
              ? "Discord"
              : connectionKind === SLACK_APP_KIND
                ? "Slack"
                : null,
        }),
        isRomes: (account) =>
          connectedAccounts.get({ platform: account.platform, accountId: account.id }) !== null,
        isOwnAccount: (connectionId) => {
          const kind = connectionKindOf(connectionRegistry)(connectionId);
          return kind !== null && linkOf(kind) === "own_account";
        },
      }),
    },
    hookChannels,
  );
  recorderOfDeliveries = inboundRecorder;
  // Agents hears each recorded message first, so its wake is held out of
  // catch-up before anything reads it.
  const hookMessagesSaid = messagesSaid({
    chats: chatsWired.chats,
    sessions: webchatRepo,
    recording: inboundRecorder,
    events: chatsEvents,
    wakes: chatsWired.links,
    ownAccount: speaksAsRomesOwnAccount,
  });
  // A hook may also hear a channel itself. The host appends to this list too.
  const hookHeardChannels = enteredChannels(hookChannels);
  const hookChatStop = legacyChatIdStop(chatStop);
  // Rome answers every message said on a connection itself.
  const connectionChats = appRuntimeRepositories.chats;
  if (!connectionChats) throw new Error("Rome cannot answer connection messages without Chats");
  actionRegistry.register(
    answerMessageAction({
      agentRunner,
      wakeGateFor,
      chats: connectionChats,
      resolveProfilePath: resolveProfileMemoryPath,
    }),
  );
  const connectionMessages = new ConnectionMessages({
    answer: (request) =>
      actionEngine.run(ANSWER_MESSAGE_ACTION, answerArgs(request), answerRunContext(request)),
    chatSettings: appChatSettings,
    chatStop: hookChatStop,
    channels: hookHeardChannels,
    messagesSaid: hookMessagesSaid,
    accountAgentOf: hookAgentOf,
    runsOwnTurns: (agent) => deprecatedRunsOwnTurns(agentLoader.find(agent)),
    wakeGateFor,
    fromOwnOtherAccount: (message) =>
      saidByOwnOtherAccount(channelRecords, speaksAsRomesOwnAccount, message),
  });
  await connectionMessages.register();
  // Every app that declares a channel-message hook hears through its own,
  // each created with the same deps.
  const clearHookFailure = (appId: string) => {
    runtimeStatusFailures.clearSources((source) => source === `channel-message:init:${appId}`);
    refreshRuntimeAppStatus();
  };
  const messageHooks = new ChannelMessageHooks({
    catalog: appCatalog,
    deps: {
      actionEngine,
      chatSettings: appChatSettings,
      conversationSettings: appChatSettings,
      chatStop: hookChatStop,
      channels: hookHeardChannels,
      messagesSaid: hookMessagesSaid,
      accountAgentOf: hookAgentOf,
      linkedAgentOf: hookAgentOf,
      // The SDK keeps the name it shipped with; it means `deprecatedRunsOwnTurns`.
      unsafeTestOnlyBypassesInbox: (agent) => deprecatedRunsOwnTurns(agentLoader.find(agent)),
      wakeGateFor,
    },
    onFailed: (appId, error) => markAppFailed(`channel-message:init:${appId}`, appId, error),
    onLoaded: (appId) => clearHookFailure(appId),
    onReset: (appId) => clearHookFailure(appId),
  });
  // A hook subscribes to every channel that can receive, and a channel's
  // subscription follows whatever backs it. Only a channel added later, when a
  // new account first unlocks Talk, reaches the hooks again, through
  // `addChannels`.
  await messageHooks.start();
  // Installing, removing, enabling or disabling an app starts or stops its
  // hook alone.
  // The status file was written earlier in the same change, so what a hook
  // change reports is written after it.
  const persistHookStatus = async () => {
    try {
      await writeAppRuntimeStatus(refreshRuntimeAppStatus());
    } catch (err) {
      log.warn("failed to persist channel-message runtime status", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  appCatalog.subscribe(async function channelMessageHooksSubscriber(event) {
    await messageHooks.follow(event.appId);
    await persistHookStatus();
  });

  // A later channel minted at runtime (a second Feishu bot) joins the channel
  // list when its Connection first unlocks Talk, before its stream starts, and
  // a hook that takes added channels subscribes to it.
  connectionRegistry.onUnlocked("chat", (connection) => {
    const channel = joinLaterChannel({ ...portsDeps, db, readBack, channels }, connection);
    if (!channel) return;
    recordedChannels.push(...chatsWired.recordedSends([channel]));
    const added = legacyChatIdChannels(
      chatsWired.recordedSends(withInboundSpans([channel], "channel-message")),
    );
    inboundRecorder.addChannels(added);
    // Subscribe before the new account receives.
    const heard = enteredChannels(added);
    hookHeardChannels.push(...heard);
    void connectionMessages.addChannels(heard);
    void messageHooks.addChannels(heard);
  });

  await convertOlderGrants(connectionsRepository);
  // Hydrate connection/grant state without starting provider transports, so
  // the boot passes below finish before any Talk epoch can admit messages.
  await connectionRegistry.load({ deferCapabilities: true });
  // An account exists only while connected, so one an earlier version left
  // unconnected goes before any channel is recorded for it.
  await removeUnconnectedAccounts(connectionRegistry);
  // A grant from before grants named their account learns it now, so the next
  // connect of that account is refused.
  await recordGrantAccounts(connectionRegistry);
  // Routines saved under a tool's old global name move to the service's own tool,
  // once Rome can tell the account they are for.
  const recalledRoutines = await routinesRepo.deprecatedRewriteCalls((name, args) =>
    currentCallOf(held, (kind) => connectionRegistry.getDescriptor(kind)?.oldCalls, name, args),
  );
  if (recalledRoutines.length > 0)
    log.info("old tool names on routines rewritten", { renamed: recalledRoutines });
  // The account profile cache learns each held chat grant's account name, as
  // a connect does, so an account connected before it learned from grants
  // keeps its name after a disconnect.
  backfillOwnAccountProfiles(
    accountProfilesRepo,
    db,
    (await connectionsRepository.all()).filter((c) => talks(c.connectionKind)),
    (kind) => connectionRegistry.getDescriptor(kind),
  );
  // Agent links the move to account keys could not place go to the accounts
  // their connections now reach.
  connectedAccounts.placeUnplaced();
  // Connections minted before channels were recorded get theirs now. Each
  // connection kind held one, so each takes its connection kind's name.
  await claimChannels(
    db,
    channelRecords,
    connectedAccounts,
    connectionRegistry.all().filter((c) => talks(c.connectionKind)),
    async (id) => domainOfGrant(await connectionRegistry.grantOf(id)),
  );
  // A channel recorded before channels knew their account learns it from its
  // connection's grant.
  await recordChannelAccounts(db, channelRecords, connectionRegistry);
  // Legacy chats move into Chats once their channel knows its account, before
  // any channel hears anything (src/db/chats-backfill.ts).
  backfillLegacyChats(db);
  // Question cards stored before cards were described as data get their
  // description (src/webchat/question-card-backfill.ts).
  backfillQuestionCards(db);
  // Instructions chats kept on their rows move to their memory files, before
  // any chat runs (src/concierge/chat-memory-backfill.ts).
  await backfillChatMemory(db, settingsRepo).catch(logStepFailure("chat memory backfill failed"));
  // A voice terms list left off from when it was off by default turns on once,
  // before Dream or Memory can write it (src/voice-input/voice-terms.ts).
  await turnVoiceTermsOnOnce(settingsRepo);
  // The members learn the guardian's seat, and on the first run the invited
  // emails, before the dashboard snapshot below is loaded from them. A failure
  // is logged and Rome starts, so the guardian can still sign in. Until a run
  // or a save of the invited emails succeeds, Rome Cloud is not sent the list,
  // and when an older build saved a list the run did not read, no member gets
  // in (src/access/application/backfill-members.ts). The run is retried only at
  // the next start.
  const membersKnown = await backfillMembers(db).then(
    () => true,
    (err: unknown) => {
      log.error("members backfill failed", { error: err instanceof Error ? err.name : "unknown" });
      return false;
    },
  );
  // A direct message stored before Rome recorded who wrote there gets that
  // person as its owner, once the members are known
  // (src/sessions/direct-message-owners.ts).
  if (membersKnown) {
    const enter = accountEntry({ db });
    await backfillDirectMessageOwners(db, {
      // An account whose lookup failed is asked again at the next start.
      personOf: async (account) => {
        const entry = await enter(account);
        if (entry.kind === "entered") return entry.person;
        return entry.kind === "refused" && entry.failed ? "unsure" : null;
      },
      ownAccount: speaksAsRomesOwnAccount,
    }).catch(logStepFailure("direct message owners backfill failed"));
  }
  await repairGuardianName({
    db,
    settingsRepo,
    renameGuardian: (name) => guardianRenamed(memberContext(db), name),
  }).catch(logStepFailure("guardian name repair failed"));
  connectionRegistry.startCapabilities();
  addedServices.start();
  // Renew expiring OAuth tokens before they lapse, so that no call has to fail
  // first, and `gh` and `git`, which report no refusal, keep working.
  const stopExpiringCredentialRenewal = startExpiringCredentialRenewal(connectionRegistry);

  try {
    await writeAppRuntimeStatus(refreshRuntimeAppStatus());
  } catch (err) {
    log.warn("failed to persist app runtime status", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // The transport lifecycle is entirely registry-owned: every channel is a
  // ConnectionDescriptor whose messaging client the registry starts on unlock. No
  // adapter-level start() loop exists.

  if (relayDrains.length > 0) {
    relayDrainer.start();
    for (const drain of relayDrains) {
      log.info("relay drainer started", {
        target: `${drain.targetAppId}/${drain.targetPath.join("/")}`,
      });
    }
  }

  // Keep the live drainer pointed at the catalog-resolved target. AppCatalog
  // hot-swaps installed/enabled apps at runtime, so installing, disabling, or
  // upgrading the app that declares api.relayWebhook changes which app/path the
  // drain resolves to. Without this the drainer would keep replaying to the old
  // target (or loop on 5xx after the consumer disappears) until a manual save.
  // A connection claiming or releasing the mailbox changes it the same way.
  let activeRelayDrains = relayDrains;
  let relayReload: Promise<void> = Promise.resolve();
  const reloadRelayDrains = (cause: string) => {
    relayReload = relayReload
      .then(async () => {
        const next = await resolveDrains();
        if (relayDrainsEqual(activeRelayDrains, next)) return;
        activeRelayDrains = next;
        await relayDrainer.reload(next);
        log.info(`relay drains reloaded after ${cause}`, {
          targets: next.map((d) => `${d.targetAppId}/${d.targetPath.join("/")}`),
        });
      })
      .catch((err) => log.error("relay drains not reloaded", { error: String(err) }));
    return relayReload;
  };
  appCatalog.subscribe(async function relayDrainSubscriber() {
    await reloadRelayDrains("catalog change");
  });
  refreshRelayDrains = () => void reloadRelayDrains("a mailbox claim changed");
  if (mailboxClaims.any) refreshRelayDrains();

  const workerRpcServer = new WorkerRpcServer(
    {
      eventService,
      eventCatalog,
      appLifecycle,
      appStore,
      hasRegisteredAction: (name) => actionRegistry.has(name),
      isExplicitAction: (name) => actionRegistry.isExplicit(name),
      canonicalActionName: (name) => actionRegistry.getCanonicalName(name),
      validateActionArgs: (name, args, account) => actionRegistry.validateArgs(name, args, account),
      actionAccount: (name, account) => actionRegistry.accountFor(name, account),
      sendApprovalCard: (approval) => sendApprovalCard(approvalCardChannels, approval),
    },
    {
      ...routineWorkerCalls({
        routinesRepo,
        routineEngine,
        routineCreation,
      }),
      ...connectionToolWorkerCalls(actionRegistry, mainTools),
      ...githubWatchWorkerCalls(actionRegistry),
      ...composioWorkerCalls(actionRegistry),
      ...connectionWorkerCalls({
        appConnections,
        appIdForAction: (actionName) => {
          const metadata = actionRegistry.getMetadata(actionName);
          return metadata?.ownerType === "app" ? metadata.ownerId : null;
        },
        connectionRegistry,
        emailConnectionId: () => emailConnection(connectionRegistry, channelOf)?.id,
      }),
      ...chatWorkerCalls({
        channelsService,
        chatSettings,
        agentNames: agentNameResolver,
        intoConciergeChat,
        intoTaskChat,
      }),
      ...sessionWorkerCalls({
        backendTurnRunner,
        notify: notifyClient,
        privateOwnerOf: privateOwnerOfChat,
      }),
      ...agentWorkerCalls({
        hasAgent: (name) => agentLoader.find(name) !== undefined,
        // Same allow-list resolution as the agent session's tool gate.
        hasAction: (agentName, actionName) => agentRunner.hasAction(agentName, actionName),
      }),
      ...instanceWorkerCalls({
        systemUpgrade: systemUpgradeService,
        feedback: feedbackClient,
        cloudProfile: cloudProfileClient,
        romeCreditsImages,
      }),
    },
  );
  actionEngine.setWorkerRpcServer(workerRpcServer);
  actionEngine.startWorkerWarmPool();
  // Fallback for worker→main RPC issued from action bodies that run in the main
  // process (no parent IPC channel) — e.g. an agent turn proxied back to main
  // whose tool calls execute in-process. Without this, those calls throw
  // "WorkerRPC: not running in a Node.js child process".
  setWorkerRpcInProcessDispatcher((method, params) =>
    workerRpcServer.dispatchInProcess(method, params),
  );
  appCatalog.subscribe(async function actionWorkerWarmPoolInvalidator() {
    await actionEngine.restartWorkerWarmPool();
  });
  // An app-keys change edits process.env after app code may have captured it:
  // warm workers hold a fork-time env snapshot, and main-process app modules
  // (API handlers via AppApiDispatcher, hook chains) can read env at module
  // scope and stay cached — the import cache key is file identity, which an
  // env change never touches. Salt the cache (so every later import
  // re-evaluates), recycle the workers, and reload the hook chains, in that
  // order — a reload before the bump would reinstall the stale modules.
  const refreshAppRuntimeEnv = async (): Promise<void> => {
    bumpModuleEnvEpoch();
    await actionEngine.restartWorkerWarmPool();
    await reloadLifecycleHooks("app-keys-change");
    await reloadTurnMiddlewareHooks("app-keys-change");
    await messageHooks.reload();
    await persistHookStatus();
  };
  const permissions = new Permissions();
  try {
    await loadAppPermissions(db, permissions);
  } catch (err) {
    log.warn("Failed to load publicAccess settings; starting with empty allow-list", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const dashboardAccessStore = new DashboardAccessStore(settingsRepo, db);
  const visitorAllowListSync = new VisitorAllowListSync({
    raiseRevisionPast: (floor) => dashboardAccessStore.raisePast(floor),
  });
  try {
    await dashboardAccessState.load(db);
  } catch (err) {
    log.warn("Failed to load the members' emails; starting with an empty allow-list", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  computerUse.start();

  // Wire the process-global feature-flag backend (Statsig) when a server secret
  // is configured, then apply any FEATURE_GATE_* env overrides on top. The
  // backend background-polls its rule set, so flipping a gate takes effect
  // without restarting.
  //
  // The Statsig import is dynamic and tolerant of failure so a broken native
  // binding turns every gate off instead of crashing boot. The env
  // overrides are applied afterwards so they win over the backend (and work with
  // no Statsig wired at all — the break-glass / local-dev knob).
  let shutdownFeatureFlags: (() => Promise<void>) | undefined;
  if (config.statsigServerSecretKey) {
    try {
      const { initStatsig } = await import("@rome-os/libs/feature-flags/statsig");
      shutdownFeatureFlags = initStatsig(
        config.statsigServerSecretKey,
        createLogger("feature-flags"),
      );
    } catch (err) {
      log.warn("feature-flag backend init failed; gates fail closed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const { installEnvGateOverrides } = await import("@rome-os/libs/feature-flags/env-overrides");
  const gateOverrides = installEnvGateOverrides(process.env);
  const isCloudAuthEnabled = () => resolveCloudAuthEnabled(db);
  log.info("Feature gates configured", {
    slug: resolveInstanceSlug() ?? null,
    gateConfigured: shutdownFeatureFlags !== undefined,
    gateOverrides,
  });

  const connectEmailWithoutClick = async (trigger: "seat-created" | "boot") => {
    try {
      const connected = await autoConnectEmail({
        registry: connectionRegistry,
        provision: () => mailProvider.provision(),
        settings: settingsRepo,
      });
      if (connected) log.info("email connected without a click", { trigger });
    } catch (err) {
      log.warn("email auto-connect failed; the guardian can connect it in settings", {
        trigger,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Bound once the favor runner exists, below.
  let provisionAfterLink = async (): Promise<void> => {};
  let internalApi: ApiHandle | undefined;
  try {
    const apiDeps: ApiDeps = {
      connections,
      agentNameEvents,
      personalData: personalDataRepo,
      devices,
      describedDevices: described,
      concierge,
      connectOrigins,
      ...(connectionIntros ? { connectionIntros } : {}),
      feedback: feedbackClient,
      provisionAfterLink: () => provisionAfterLink(),
      autoConnectEmail: () => connectEmailWithoutClick("seat-created"),
      cloudProfile: cloudProfileClient,
      romeNode,
      channelsService,
      chatSettings,
      messaging,
      actionEngine,
      actionLoader,
      guardianPerson: async () => (await guardianWithAccounts(memberContext(db)))?.person ?? null,
      channels,
      platformOfChannel,
      recordedOn: (platform: string) => channelRecords.namesOn(platform),
      sendersOn: runningSendersOn(channelRecords, connectionRegistry),
      accountOf: (channel: string) => channelRecords.accountOf(channel),
      accountNames,
      assistants: listedAgents,
      webchatRepo,
      voidAccountCodesIn: accountCodesVoidedIn({ codes: accountCodes }),
      recording: {
        adapters: chatsWired.adapters,
        chats: chatsWired.chats,
        messages: chatsWired.messages,
      },
      ownPlatforms: ownPlatforms(),
      chats: chatsWired.chats,
      messages: chatsWired.messages,
      webhookInvocationsRepo,
      approvalsRepo,
      approvalHandler,
      backendTurnRunner,
      routineEngine,
      eventAccountFor: accountOfEvents,
      serviceEvents,
      routinesRepo,
      routineRunsRepo,
      appCatalog,
      agentsByName: () => agentsByLegacyName(agentLoader.list(), artifactIdentity.legacyBindings),
      appManager,
      romeCloudListings,
      appStore,
      actionRegistry,
      agentLoader,
      skillCatalog,
      ogImageStore,
      db,
      settingsRepo,
      computerUse,
      connectionKinds,
      appKeysRepo,
      appKeyInjector,
      refreshAppRuntime: refreshAppRuntimeEnv,
      appRuntimeRepositories,
      sentinelLogRepo,
      actionExecutionsRepo,
      sessionRepository,
      agentSessionManager,
      sessionOpeningFor: openingFor,
      conversationTitleGenerator,
      agentRunner,
      subagentCalls,
      agentTurnStreamRegistry,
      modelAccounts,
      codexAccountService,
      claudeAccount,
      defaultProviders,
      geminiPilot: gemini?.connection,
      nextModel: createNextModel({
        preview: (request) => modelResolver.preview(request),
        // The account's own report, read in memory: a chat read touches no credential.
        claudeCompatible: async () =>
          modelAccounts.read().anthropic?.account.authMethod === "stored-compatible",
        agent: (agentName) => agentLoader.find(agentName)?.definition,
        // A chat on a connection runs what its connection's turn picks.
        storedModel: (chat, held) =>
          chat.type === "channel"
            ? concierge.connectionModel(chat, held)
            : (concierge.followingModel(chat) ?? chat.largeModelSelection ?? null),
        autoSelection: (chat) => chatProviders.autoSelection(chat),
        sessionPin: async (chat, agentName) => {
          const agent = agentLoader.find(agentName)?.name ?? agentName;
          const session = await sessionRepository.current(chatSessionKey(chat), agent);
          return session?.provider && session.model
            ? { providerId: session.provider as ProviderId, model: session.model }
            : undefined;
        },
        onRomeCredits: () =>
          runsOnRomeCredits(defaultProviders.current(), defaultProviders.signedIn()),
        heldProvider: (chat) => chatProviders.heldProvider(chatSessionKey(chat)),
      }),
      providerFailures,
      turnTiers,
      chatProviders,
      romeCreditsUsable: () => codexLoginChoice.creditsUsable(),
      romeCreditsProxy: romeCreditsProxyRoutes(config.internalApi.host),
      permissions,
      dashboardAccessState,
      voiceInput: createVoiceInputSource({
        romeCloud: romeCloudAccess,
      }),
      transcriptionUsage: usageRecorder,
      speaker: createSpeakerSource({ credentials: speechCredentials }),
      overSpeechJudges: () => createOverSpeechJudge(modelResolver),
      speakingChanges,
      dashboardAccessStore,
      visitorAllowListSync,
      teamGitHubRoutes: commitCreditWired.routes,
      commitCreditCard: commitCreditWired,
      teamInviteDelivery: teamInviteDelivery({
        send: (mail) => mailProvider.send(mail),
        provision: () => mailProvider.provision(),
        notify: (body) => notifyClient.send({ body }),
      }),
      phoneWatching,
      dashboardActivity,
      relayDrainer,
      mailboxClaims,
      bootVersionReport,
      favorService,
      appConnections,
      systemUpgradeService,
      releaseNotes: new ReleaseNotes({
        baseUrl: config.releaseNotesUrl,
        cacheDir: getReleaseNotesCacheDir(),
      }),
      isCloudAuthEnabled,
      loginUsage: usageRecorder,
      connectionRegistry,
      setupManager,
      addedServices,
      githubAppInstall: readGithubAppInstall,
      githubFormerUrls: formerGithubUrls,
      // The pages shared with Notion, on its card in Settings only.
      notionPages: notionPages(connections),
      linkPreviews: createLinkPreviews({ readGithubToken: readGithubAccessTokenFile }),
      connectionSources: [composioSource(composioConnections)],
    };
    // Each feature serves both of its interfaces from one value: leaving one
    // out of this list leaves it out of Rome.
    apiDeps.features = [];
    for (const feature of apiDeps.features) {
      for (const action of feature.actions) actionRegistry.register(action);
    }
    internalApi = await startApi(config.internalApi, apiDeps);
  } catch (err) {
    log.warn("Failed to start internal API", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const favorDispatchRunner = new FavorDispatchRunner({
    favorService,
    actionEngine,
    canSync: () => isInstanceLinked(),
  });

  // Whom a routine's fires act for.
  const routineOwner = async (row: Parameters<typeof toRoutine>[0]) => {
    const actor = (await routinesRepo.creatorOf(row.id)) ?? (await legacyActorOf(toRoutine(row)));
    return sessionOwnerKey(actor ?? undefined) ?? GUARDIAN_OWNER;
  };
  await pauseRetiredEventRoutines({
    routines: routinesRepo,
    tell: async (row, service) => {
      const owner = await routineOwner(row);
      await concierge.sayAsRome(
        (await concierge.deliveryChat(row.chatId, owner)) ?? (await concierge.ensureChatId(owner)),
        {
          type: "text",
          content: retiredEventNotice(row.name, service, await concierge.language()),
        },
        `retired-event:${row.id}`,
      );
    },
  });
  await carrySavedDeviceCalls({
    routines: routinesRepo,
    devices,
    startRomeNode: provisionNodeCaller,
    ask: async (row, tool, names) => {
      // An older routine that acts for anyone else never ran on a device, so
      // there is no choice to ask for.
      if ((await routineOwner(row)) !== GUARDIAN_OWNER) return;
      await concierge.sayAsRome(
        await concierge.ensureChatId(GUARDIAN_OWNER),
        {
          type: "text",
          content: deviceChoiceNotice(row.name, tool, names, await concierge.language()),
        },
        `device-choice:${row.id}`,
      );
    },
  });
  const storedSources = await nameStoredSources(routinesRepo, serviceEvents.meant);
  if (storedSources.named > 0)
    log.info("event routines from before sources now name theirs", { named: storedSources.named });
  await githubEvents.endFormerWaits(storedSources.byName, () => {
    // Saved again, a state from an older Rome has its earlier events subscribed to.
    for (const { service, connectionId } of held.all())
      if (service === "github")
        eventSubscriptions.putSyncState(connectionId, eventSubscriptions.syncStateOf(connectionId));
  });
  await routineEngine.start();
  followDevices = (list) =>
    void moveSavedDeviceCalls({ routines: routinesRepo, engine: routineEngine }, list);
  // Rome may have stopped between a phone's report and the move.
  described.readAgain();
  formerGithubUrls.start();
  for (const { kind, label } of MAILBOXES)
    try {
      takeOverMailWatch(
        db,
        kind,
        held.all().find((each) => each.kind === kind),
      );
    } catch (error) {
      log.error("mail watch not taken over; new mail starts again from now", { label, error });
    }
  try {
    const byRepository = held.all().find(({ kind }) => kind === "github_app");
    if (byRepository) adoptGithubAppWatches(db, byRepository.account);
  } catch (error) {
    log.error("repositories followed through the GitHub App not taken over", { error });
  }
  await newMail.start();
  connections.start();

  favorDispatchRunner.start();

  // Everything that needs a linked instance: the node caller, the self-provisioned
  // relay mailbox (re-minted with a full-TTL drain key each time), the first
  // favor sync, and the dashboard allow-list Rome Cloud lists visitors from. Run
  // after the boot identity check, after a sign-in links, and when a background
  // check links an instance that was not linked. Each step is idempotent and
  // handles a missing credential, so one failing never stops the next.
  provisionAfterLink = async () => {
    const steps = [
      // A card prints the instance host, and an adopted instance has a new one:
      // render the cards the store no longer has under the current host. First,
      // as it only starts the renders.
      async () => {
        for (const app of appCatalog.listResolved()) {
          await ogImageSubscriber({ appId: app.appId, change: "changed", current: app });
        }
      },
      provisionNodeCaller,
      // Rome Node may only run from here on, and the devices are asked through it.
      async () => described.readAgain(),
      () => provisionRelayMailboxAtBoot({ settingsRepo, appCatalog, relayDrainer, mailboxClaims }),
      () => favorDispatchRunner.runOnce(),
      () => syncStoredVisitorAllowList(dashboardAccessStore, visitorAllowListSync),
    ];
    for (const step of steps) {
      await step().catch((err) => {
        log.warn("provisioning after link failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  };
  const unsubscribeInstanceLinked = onInstanceLinked(() => void provisionAfterLink());

  // Rome reserves 3:00–3:30am local for upgrades; the probe runs at the start
  // of that window. There is no bespoke scheduler — the routine cron *is* the
  // placement. The trigger is `floating`: 3am means 3am in the
  // guardian's *current* timezone, re-resolved on every boot and whenever they
  // change it — so the upgrade window follows the guardian rather than freezing
  // the host zone at first boot. The seed `tzid` is the zone at creation; the
  // scheduler ignores it for floating and uses the live guardian zone.
  // Idempotent: a disabled routine still suppresses a duplicate on the next boot.
  const existingRoutines = await routinesRepo.findAll();
  const hasSystemUpgrade = existingRoutines.some((r) => r.actionName === "system:system_upgrade");
  if (!hasSystemUpgrade) {
    const tzid = await resolveGuardianTimezone(settingsRepo);
    try {
      const result = await actionEngine.run(
        "system:create_routine",
        {
          name: "system_upgrade",
          trigger: {
            type: "schedule",
            tzid,
            tzMode: "floating",
            localTime: "03:00",
            rrule: "FREQ=DAILY",
          },
          actionName: "system:system_upgrade",
          args: {},
        },
        { initiator: "startup:system-events" },
      );
      if (result.status === "error") {
        throw new Error(result.error);
      }
      if (result.status === "pending_approval") {
        throw new Error('Action "system:create_routine" unexpectedly requested approval');
      }
      log.info("system upgrade probe scheduled daily at 03:00", { tzid });
    } catch (err) {
      log.warn("failed to schedule system_upgrade", { error: err });
    }
  }
  const journalCleanupLog = createLogger("journal-cleanup");

  async function runJournalCleanup() {
    try {
      const retentionDays = (await settingsRepo.get<number>("journalRetentionDays")) ?? 7;
      const cutoff = new Date(Date.now() - retentionDays * 86400000);
      const activeIds = await approvalsRepo.findActiveRootExecutionIds();
      await executionJournalRepo.deleteOlderThan(cutoff, activeIds);
      journalCleanupLog.info("journal cleanup completed", {
        retentionDays,
        excludedActiveIds: activeIds.length,
      });
    } catch (err) {
      journalCleanupLog.error("journal cleanup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let traceArchiveIdentity:
    | { accountId: string; instanceId: string; credential: string | null }
    | undefined;
  const traceArchivesRepo = new TraceArchivesRepository(db);
  const chatOutputsRepo = new ChatOutputsRepository(db);
  const traceArchiver = new TraceArchiver({
    repo: traceArchivesRepo,
    storage: new TraceArchiveStorage({
      linked: isInstanceLinked,
      bearer: cloudBearer,
      origin: getRomeCloudOrigin,
    }),
    // An older chat reads its Outputs back from tool blocks that pruning removes.
    beforePrune: async (sessionId) => {
      const since = chatOutputsRepo.recordingSince();
      if (chatOutputsRepo.needingBackfill([sessionId], since).length === 0) return;
      chatOutputsRepo.backfill(sessionId, await webchatRepo.getMessages(sessionId), since);
    },
    onPass: (stats) => settingsRepo.set("traceArchiveStatus", stats),
    identity: () =>
      traceArchiveIdentity?.credential === instanceCredentialId() && traceArchiveIdentity
        ? { accountId: traceArchiveIdentity.accountId, instanceId: traceArchiveIdentity.instanceId }
        : undefined,
    isRunning: (sessionId) =>
      (internalApi?.hasActiveTurns(sessionId) ?? false) ||
      agentTurnStreamRegistry.listBySession(sessionId).length > 0,
  });
  const stopTraceArchiveMaintenance = startTraceArchiveMaintenance({
    archiver: traceArchiver,
    vacuum: async () => {
      const timezone = await resolveGuardianTimezone(settingsRepo);
      vacuumTraceDatabase(traceArchivesRepo, {
        timezone,
        turnRunning:
          (internalApi?.hasActiveTurns() ?? false) || agentTurnStreamRegistry.hasActiveTurns(),
      });
    },
  });

  await runJournalCleanup();
  const journalCleanupInterval = setInterval(runJournalCleanup, 6 * 3600000);

  const activeChannels = (await channelsService.list())
    .filter((channel) => channel.sendable)
    .map((channel) => channel.name);
  const allRoutines = await routinesRepo.findEnabled();
  const agentNames = agentLoader.list().map((agent) => agent.name);
  const discoveredServers = Object.keys(capabilityDiscovery.getCdpMcpServers());
  const appIds = appCatalog.listResolved().map((app: ResolvedApp) => app.appId);
  const actionOwners = actionRegistry.list().map((name) => {
    const metadata = actionRegistry.getMetadata(name);
    return metadata ? `${name}:${metadata.ownerType === "app" ? metadata.ownerId : "core"}` : name;
  });
  const agentOwners = agentLoader
    .list()
    .map((agent) => `${agent.name}:${agent.ownerType === "app" ? agent.ownerId : "core"}`);
  // Every boot step above is done, so app-started hooks can rely on actions,
  // routines, and agents. The API already serves requests, so an install may
  // be mid-refresh: open between refreshes, never inside one.
  await appCatalog.whenIdle(() => appStartedDispatcher.open(appCatalog));

  log.info("Rome started", {
    processUptimeMs: Math.round(process.uptime() * 1000),
    containerUptimeMs: containerUptimeMs(),
    apps: appIds.length > 0 ? appIds : ["none"],
    channels: activeChannels.length > 0 ? activeChannels : ["none"],
    agents: agentNames,
    agentOwners,
    actions: actionOwners,
    appActionsLoaded: appActionReload.loaded.length > 0 ? appActionReload.loaded : ["none"],
    appActionFailures: appActionReload.failed,
    routines: allRoutines.length,
    discoveredCdpServers: discoveredServers.length > 0 ? discoveredServers : ["none"],
  });

  void codexAppServerManager.warmup().catch((err) => {
    log.warn("codex app-server warmup failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  void modelAccounts.refresh().catch((err) => {
    log.warn("initial model accounts refresh failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // Startup is known-good: record this version as the last completed boot so
  // the next boot's upgrade comparison runs against it.
  await commitBootVersion(settingsRepo, getBuildInfo());

  // The API, actions and agents are ready. One continuation runs at a time,
  // outside boot, and each rechecks its chat after waiting in the webchat queue.
  // Each continuation acts for the person whose turn it continues.
  const continuationActorOf = (turn: { sessionId: string; turnId: string }) =>
    continuationActor(db, webchatRepo, turn);
  const continuationSeveralPeople = (turn: { sessionId: string; turnId: string }) =>
    continuationHasSeveralPeople(webchatRepo, turn);
  void continueInterruptedTurns(
    endedTurns,
    webchatRepo,
    backendTurnRunner,
    Date.now(),
    continuationActorOf,
    continuationSeveralPeople,
  ).catch((error) => {
    log.warn("restart continuations failed", { error: String(error) });
  });
  // Subscribes after the first account read may have settled, so it also reads the
  // remembered state: a limit that ended while Rome was down is swept now.
  const stopUsageLimitContinuation = startUsageLimitContinuation({
    accounts: modelAccounts,
    repo: webchatRepo,
    runner: backendTurnRunner,
    actorOf: continuationActorOf,
    severalPeopleOf: continuationSeveralPeople,
    // A Concierge turn a limit stopped shows its messages failed; run again,
    // they work again until the continuation ends. A provider card in the
    // chat settles once the continued turn succeeds.
    onContinue: (turn) => {
      providerFailures.continuing(turn.sessionId);
      return concierge.deps.tasks.repo.reopenTurn(turn.sessionId, turn.turnId);
    },
  });

  // Best-effort instance-identity check. Fire-and-forget: announces
  // which account this instance is bound to, reports the running version, and
  // bumps the server's lastSeen without ever blocking or failing boot. The same
  // prove result records the bound account onto the guardian seat — no second
  // prove.
  //
  // It also gates connecting email for a seat created before sign-in connected
  // it: only an enrolled instance can provision an inbox, and a warm-pool
  // instance with no seat has no owner to provision one for.
  void logInstanceIdentityAtBoot(settingsRepo, getBuildInfo().version)
    .then(async (identity) => {
      await recordResolvedAccount(db, identity);
      // The seat may have gained or changed its email, and the dashboard
      // snapshot holds it.
      await dashboardAccessState
        .load(db)
        .catch(logStepFailure("dashboard snapshot not reloaded after the seat changed"));
      // Signer mode links the instance during this check, so provisioning waits for it.
      await provisionAfterLink();
      if (identity.status !== "ok") return;
      traceArchiveIdentity = {
        accountId: identity.identity.accountId,
        instanceId: identity.identity.instanceId,
        credential: instanceCredentialId(),
      };
      if (!(await getGuardianAuthState(db)).exists) return;
      await connectEmailWithoutClick("boot");
    })
    .catch((err) => {
      log.warn("boot-time email auto-connect check failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });

  // Beyond the boot-time prove, re-verify the instance token every 15 minutes so
  // a mid-session revocation is noticed within one interval. On a terminal
  // signal it clears the credential (DB + cache), which flips the instance back
  // to "not enrolled" and routes the dashboard to the connect flow.
  const stopInstanceHeartbeat = startInstanceIdentityHeartbeat({ store: settingsRepo });

  // Report turns and app or routine runs to Rome Cloud while signed in.
  const usageReporter = new UsageReporter({
    outbox: usageOutboxRepo,
    executions: actionExecutionsRepo,
    settings: settingsRepo,
    attribution: usageAttribution,
    access: romeCloudAccess,
  });
  usageReporter.start();

  process.on("unhandledRejection", (reason) => {
    const shutdownLog = createLogger("shutdown");
    shutdownLog.error("unhandled rejection", {
      error: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
    // Flush the ERROR record to ClickStack (bounded) before exiting; a raw
    // `process.exit(1)` here discards the BatchLogRecordProcessor's queue.
    void flushTelemetryThenExit(1);
  });

  process.on("uncaughtException", (err) => {
    const shutdownLog = createLogger("shutdown");
    shutdownLog.error("uncaught exception", {
      error: err.message,
      stack: err.stack,
    });
    void flushTelemetryThenExit(1);
  });

  let shuttingDown = false;

  async function gracefulShutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    gemini?.close();
    const shutdownLog = createLogger("shutdown");
    shutdownLog.info("shutting down", { signal });
    // A connect still running ends now, so none grants while the rest drains.
    const setupsStopped = setupManager.stop();
    // Stop accepting webhooks before Events stops dispatching to listeners.
    const relayStopped = relayDrainer.stop().then(
      () => shutdownLog.info("relay drainer stopped"),
      (error: unknown) => shutdownLog.error("error stopping relay drainer", { error }),
    );
    formerGithubUrls.stop();
    const followingStopped = connections.stop();
    const eventsStopped = events.stop();
    await stopTraceArchiveMaintenance();
    routineEngine.stop();
    shutdownLog.info("routine engine stopped");
    // Before the model providers close, so a triage they cut off is not taken for a failed one.
    serviceFollows.stop();
    following.stop();

    if (internalApi) {
      try {
        await internalApi.close();
        shutdownLog.info("internal API stopped");
      } catch (err) {
        shutdownLog.error("error stopping internal API", { error: err });
      }
    }

    stopExpiringCredentialRenewal();

    // Mail handlers still need the connection registry and action workers.
    // Stop inbound chats before closing the model providers they can call.
    await Promise.all([eventsStopped, relayStopped, setupsStopped, followingStopped]);
    await addedServices.stop();
    try {
      await connectionRegistry.stopAll();
      shutdownLog.info("connection registry stopped");
    } catch (err) {
      shutdownLog.error("error stopping connection registry", { error: err });
    }

    stopInstanceHeartbeat();
    await computerUse.stop();
    shutdownLog.info("instance identity heartbeat stopped");

    speechCredentials.stop();
    try {
      await usageRecorder.flush();
      await usageReporter.stop();
      shutdownLog.info("usage reporter stopped");
    } catch (err) {
      shutdownLog.error("error stopping usage reporter", { error: err });
    }

    capabilityDiscovery.stop();
    shutdownLog.info("capability discovery stopped");

    stopUsageLimitContinuation();
    stopProviderFailureTurns();
    providerFailures.stop();
    stopCodexLoginChoice();
    unsubscribeInstanceLinked();
    visitorAllowListSync.stop();
    modelAccounts.close();
    shutdownLog.info("model accounts stopped");
    codexAccountService.close();
    claudeAccount.close();
    shutdownLog.info("model accounts stopped");

    codexProvider.close();
    shutdownLog.info("Codex app-server stopped");

    clearInterval(journalCleanupInterval);
    shutdownLog.info("journal cleanup timer stopped");

    favorDispatchRunner.stop();
    shutdownLog.info("favor dispatch runner stopped");

    const delegatedCancelled = actionWorkerCoordinator.cancelAll();
    shutdownLog.info("delegated action workers cancellation requested", {
      count: delegatedCancelled,
    });

    await actionEngine.stopWorkerWarmPool();
    shutdownLog.info("action worker warm pool stopped");

    if (shutdownFeatureFlags) {
      await shutdownFeatureFlags();
      shutdownLog.info("feature-flag backend stopped");
    }

    await shutdownTelemetry();
    shutdownLog.info("telemetry shut down");

    process.exit(0);
  }

  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  // Draining must cover even the first handler for a saved backlog.
  mailSubscriptions.start();
}

main().catch((err) => {
  // Boot-time telemetry is initialized early in `main()`, so a fatal boot error
  // reaches ClickStack via `createLogger` here. Flush is bounded so a down
  // collector can't wedge the failed boot.
  log.error("Failed to start Rome", {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  void flushTelemetryThenExit(1);
});
