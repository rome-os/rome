import { findConnectionTool, registerConnectionToolProxies } from "./connection-tool-calls.js";
import { registerGithubWatchActionProxies } from "./github-watch-calls.js";
import { registerComposioActionProxies } from "./composio-calls.js";
import { answerMessageAction } from "../chats/answering/answer-action.js";
import { loadConfig } from "../config.js";
import { HostExecutionService } from "../apps/host-execution/service.js";
import { getDb } from "../db/index.js";
import { requireAgent } from "../agent/index.js";
import { AgentLoader } from "./agent-loader.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { ActionLoader } from "../apps/actions/loader.js";
import { ActionEngine } from "../apps/actions/engine.js";
import { emitAgentMessage } from "../apps/actions/runtime-events.js";
import { ActionExecutionsRepository } from "../apps/repositories/action-executions.js";
import { ApprovalsRepository } from "../apps/repositories/approvals.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { noAccountLinks } from "../chats/connected-accounts/account-links.js";
import type { Channel } from "../chats/connected-accounts/connected-account.js";
import { openChannelChat } from "../connections/open-chat.js";
import type { ChannelsService } from "@rome-os/app-runtime";
import { ExecutionJournalRepository } from "../apps/repositories/execution-journal.js";
import { SentinelLogRepository } from "../db/repositories/sentinel-log.js";
import { SettingsRepository } from "../db/repositories/settings.js";
import { WebChatRepository } from "../webchat/repository.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import { chatsWiring } from "../chats-wiring.js";
import { PoliciesRepository } from "../db/repositories/policies.js";
import { RpcAgentRunner } from "../core/rpc-agent-runner.js";
import { CapabilityDiscovery } from "../core/capability-discovery.js";
import { wakeGateLoader } from "../participation/wake-gate/index.js";
import { ensureProfileMemoryInitialized, resolveProfileMemoryPath } from "../profile-memory.js";
import {
  ActionRegistryProxy,
  RomeCreditsImageProviderProxy,
  AppManagerProxy,
  AppStoreProxy,
  ChatSettingsControlProxy,
  EmailInboundControlProxy,
  BackendTurnRunnerProxy,
  EventBusProxy,
  EventCatalogProxy,
  NotifyServiceProxy,
  AgentNamesProxy,
  FeedbackServiceProxy,
  CloudProfileProxy,
  RoutineEngineProxy,
  RoutineCreationProxy,
  SystemUpgradeServiceProxy,
  ChannelsServiceProxy,
  AppConnectionsProxy,
} from "./service-proxies.js";
import { callMain } from "../apps/actions/worker-rpc-client.js";
import { AppCatalog, AppInstaller, hydrateCatalogFromLockfile } from "../apps/index.js";
import { readLockfileWithEntryIsolation } from "../apps/lockfile.js";
import { createAppRuntimeRepositories } from "./repositories.js";
import { registerLazyAppActions } from "./app-actions-wiring.js";
import { deprecatedPolicyEngine } from "./deprecated-app-ports.js";
import {
  createCodexImageGenerationProvider,
  createImageGenerationService,
} from "../capabilities/image-generation/index.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { getProfileAppsLockfilePath, getProfileInstalledAppsDir } from "../paths.js";
import { createLogger } from "../logger.js";
import {
  ARTIFACT_LEGACY_BINDINGS_SETTING,
  parseLegacyArtifactBindings,
} from "../apps/artifact-id.js";
import { createArtifactReferenceResolver } from "../apps/artifact-reference.js";
import { resolveGuardianTimezone } from "../instance/timezone.js";
import { resolveOneOffDate } from "../routines/schedule-trigger-provider.js";
import type { Trigger } from "../routines/types.js";
import { legacyChatIdChannelsService, legacyChatIdSettings } from "../apps/legacy-chat-id.js";

const log = createLogger("action-worker");

export async function createWorkerActionEngine(): Promise<ActionEngine> {
  const config = loadConfig();
  ensureProfileMemoryInitialized();
  const db = getDb(config.database);

  // Read-only worker view of the apps domain: hydrate one complete catalog
  // snapshot, then load its artifacts. Loading on every incremental hydration
  // event exposes invalid partial state (for example, main can reference a
  // subagent whose owning app has not been hydrated yet) and repeats the same
  // expected startup error once per loader and app. Workers are invalidated by
  // the main process when apps change, so they do not need local subscribers.
  // The worker must not call AppManager.boot(): boot owns main-process recovery
  // work such as staging sweeps, probes, migrations, and lockfile writes.
  const lockfilePath = getProfileAppsLockfilePath();
  const appInstaller = new AppInstaller({
    installedRoot: getProfileInstalledAppsDir(),
  });
  const appCatalog = new AppCatalog({
    installer: appInstaller,
    readLockfileEntry: async (appId) => {
      const { lockfile } = await readLockfileWithEntryIsolation(lockfilePath);
      return lockfile.apps[appId] ?? null;
    },
    getInFlight: () => undefined,
    markBroken: async () => {},
  });
  const settingsRepo = new SettingsRepository(db);
  const artifactIdentity = {
    legacyBindings: parseLegacyArtifactBindings(
      await settingsRepo.get(ARTIFACT_LEGACY_BINDINGS_SETTING),
    ),
  };
  const agentLoader = new AgentLoader(artifactIdentity);
  const actionLoader = new ActionLoader(artifactIdentity);
  const actionRegistry = new ActionRegistryImpl(artifactIdentity);
  await hydrateCatalogFromLockfile({
    lockfilePath,
    catalog: appCatalog,
  });
  await agentLoader.loadFromCatalog(appCatalog);
  await actionLoader.loadFromCatalog(appCatalog);

  const channelRecords = new ChannelRecordsRepository(db, noAccountLinks);
  const connectionKindOfChannel = (name: string) => channelRecords.connectionKindOf(name);
  const sentinelLogRepo = new SentinelLogRepository(db, (name) =>
    channelRecords.platformOfChannel(name),
  );
  const approvalsRepo = new ApprovalsRepository(db);
  // The dashboard's sessions, with each dashboard chat's lines in Chats.
  const chatsWired = chatsWiring(db, {
    accountOf: (channel) => channelRecords.accountOf(channel),
    platformOfChannel: (name) => channelRecords.platformOfChannel(name),
    channelsOn: (platform) => channelRecords.namesOn(platform),
  });
  const webchatRepo: WebChatRepository = new ChatsWebChatRepository(db, {
    chats: chatsWired.chats,
    lines: chatsWired.messages,
    links: chatsWired.links,
  });
  // An action records the messages it sent. Nothing in the worker reads a
  // place's history or hears what was said, so it keeps no channels to read
  // under and its events go nowhere.
  const appSpeakers = {
    chats: chatsWired.chats,
    adapters: chatsWired.adapters,
    speakers: chatsWired.speakers,
  };
  const appRuntimeRepositories = createAppRuntimeRepositories({
    settingsRepo,
    webchatRepo,
    speakers: appSpeakers,
    // An app's chats are read and written in Chats here too. The worker holds
    // no channels: a speaker sends through main's, which records nothing, so
    // the send goes on record once, here.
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
        // `channelsService` is built further down; an action sends after boot.
        channel: (name) => mainChannel(name, channelsService),
        open: (input) => openChannelChat({ records: webchatRepo, speakers: appSpeakers }, input),
      },
    },
  });
  const policiesRepo = new PoliciesRepository(db);
  const routinesRepo = new RoutinesRepository(db);
  const actionExecutionsRepo = new ActionExecutionsRepository(db);
  const executionJournalRepo = new ExecutionJournalRepository(db);

  const channelsService = new ChannelsServiceProxy();
  const chatSettings = new ChatSettingsControlProxy();
  const appChatSettings = legacyChatIdSettings(chatSettings);
  const wakeGateFor = wakeGateLoader({
    chatSettings: (chat) => appChatSettings.get(chat),
    policies: () => policiesRepo.findAll(),
    connectionKindOf: connectionKindOfChannel,
  });

  const actionEngine = new ActionEngine(
    actionRegistry,
    { executions: actionExecutionsRepo, approvals: approvalsRepo, journal: executionJournalRepo },
    {
      processRole: "worker",
      findAction: (name, account) => findConnectionTool(name, account),
      // Main sends the card, on the connections it records sends on.
      onApprovalCreated: async ({ approvalId, actionName, preview, channelContext }) => {
        await callMain<void>("approvals.sendCard", {
          approvalId,
          actionName,
          ...(preview ? { preview } : {}),
          ...(channelContext ? { channelContext } : {}),
        });
      },
    },
  );
  const capabilityDiscovery = new CapabilityDiscovery(config.cdpAutomationEnabled);
  // Fire-and-forget: discovery is low-priority. Awaiting it here would put its
  // cost on every forked worker's engine-build critical path (e.g.
  // send_message); let it warm up in the background instead.
  void capabilityDiscovery.start().catch(() => {
    // Best effort in workers.
  });

  const agentRunner = new RpcAgentRunner(undefined, chatsWired.replies);
  const resolveArtifactReference = createArtifactReferenceResolver({
    canonicalAgentName: (name) => requireAgent(agentLoader, name).name,
    actionRegistry,
  });

  registerLazyAppActions(
    actionLoader,
    actionRegistry,
    appCatalog,
    {
      agentRunner,
      resolveArtifactReference,
      channelsService: legacyChatIdChannelsService(channelsService),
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
      resolveOneOffDate: (trigger: Trigger) =>
        resolveOneOffDate(trigger, () => resolveGuardianTimezone(settingsRepo)),
      // Worker actions reach the live main-process services over RPC. Injecting
      // the proxies here (the real coordinators are injected in the main
      // process) lets the event/app-lifecycle actions call their dep directly
      // without branching on which process they run in.
      routineEngine: new RoutineEngineProxy(),
      routineCreation: new RoutineCreationProxy(),
      eventBus: new EventBusProxy(),
      eventCatalog: new EventCatalogProxy(),
      appStore: new AppStoreProxy(),
      appManager: new AppManagerProxy(),
      emailInbound: new EmailInboundControlProxy(),
      systemUpgrade: new SystemUpgradeServiceProxy(),
      backendTurnRunner: new BackendTurnRunnerProxy(),
      notify: new NotifyServiceProxy(),
      actionEngine,
      actionRegistry: new ActionRegistryProxy(),
      emitAgentMessage,
      resolveProfilePath: resolveProfileMemoryPath,
      // Same capability the main process wires, minus AiToolState (main-only):
      // the worker-side Codex provider reports available and relies on the
      // pinned image_gen agent's model resolution failing closed in main, whose
      // error streams back over RPC with its machine-readable code.
      imageGeneration: createImageGenerationService({
        providers: [
          createCodexImageGenerationProvider({ agentRunner }),
          new RomeCreditsImageProviderProxy(),
        ],
      }),
    },
    {
      db,
      actionEngine,
      routinesRepo,
      repositories: appRuntimeRepositories,
      appConnections: new AppConnectionsProxy(),
      hostExecution: new HostExecutionService({
        socketPath: config.hostExecutionSocket,
        enabled: config.hostExecutionEnabled,
      }),
      feedback: new FeedbackServiceProxy(),
      cloudProfile: new CloudProfileProxy(),
      agentNames: new AgentNamesProxy(),
    },
  );
  // The main process warns about these once per change in the failures. Every
  // worker process reloads the same apps, so a warn here would repeat it per
  // worker.
  if (agentLoader.getRegistryLoadFailures().length > 0) {
    log.debug("some app agents failed to load", {
      failures: agentLoader.getRegistryLoadFailures(),
    });
  }
  if (actionLoader.getRegistryLoadFailures().length > 0) {
    log.debug("some app action configs failed to load", {
      failures: actionLoader.getRegistryLoadFailures(),
    });
  }

  registerConnectionToolProxies(actionRegistry);
  registerGithubWatchActionProxies(actionRegistry);
  registerComposioActionProxies(actionRegistry);
  // Main hands every message said on a connection to this action, and it runs
  // here so its turn goes through the agent session bridge.
  const connectionChats = appRuntimeRepositories.chats;
  if (connectionChats) {
    actionRegistry.register(
      answerMessageAction({
        agentRunner,
        wakeGateFor,
        chats: connectionChats,
        resolveProfilePath: resolveProfileMemoryPath,
      }),
    );
  }
  return actionEngine;
}

/** Main's channel `name` as the worker reaches it: sending only, through
 *  main's channels service. One object per name, since a chat adapter is
 *  kept for the channel it was made for. */
const mainChannels = new Map<string, Channel>();
function mainChannel(name: string, service: Pick<ChannelsService, "send">): Channel {
  let channel = mainChannels.get(name);
  if (!channel) {
    channel = {
      name,
      send: {
        send: (chatId, message) => service.send(name, chatId, message),
        direct: null,
      },
      inbound: null,
      accounts: null,
      messages: null,
      directory: null,
    };
    mainChannels.set(name, channel);
  }
  return channel;
}
