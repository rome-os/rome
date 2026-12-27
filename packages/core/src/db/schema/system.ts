import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
  real,
  primaryKey,
  type SQLiteColumn,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { AgentInputState, StoredChatSettings } from "@rome-os/app-runtime";
import type { StoredDeviceFolder } from "@rome/api-types/devices";
import type { WorkingFolder } from "@rome/api-types/concierge";
import type { SessionActor } from "../../access/session-actor.js";
import type { UsageEvent } from "../../usage/events.js";
import { TURN_FEEDBACK_RATINGS } from "@rome/api-types/trace-segments";
import {
  APPROVAL_EXECUTION_STATES,
  APPROVAL_STATUSES,
  APPROVAL_TYPES,
} from "@rome/api-types/approvals";

const DEFAULT_WEBCHAT_PROJECT_NAME = "default";

/** Who chose a chat's stored model. docs/domains/agents.md#pinned-chat */
export type ModelSelectionBy = "owner" | "auto" | "kept";

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    agentName: text("agent_name").notNull(),
    channelThreadKey: text("channel_thread_key"),
    /** The Rome chat (`rome_sessions.id`) this session serves. Null for rows
     *  written before the column existed and for sessions whose caller named
     *  no chat. No foreign key: channel, action and subagent chats are
     *  recorded after their first session is created. */
    chatId: text("chat_id"),
    /** Which provider produced this conversation's thread, so a resumed session
     *  routes back to the SAME model (e.g. a Codex→Claude fallback continues on
     *  Claude instead of reverting to Codex). Null for legacy/undecided rows. */
    provider: text("provider"),
    modelThreadId: text("provider_thread_id"),
    /** The concrete model that produced the session's last successful turn,
     *  written by the same after-turn provider-info write. Null for legacy
     *  rows and sessions that never completed a turn. Nothing reads it yet. */
    model: text("model"),
    /** The reasoning effort the session's last successful model turn ran with,
     *  as the provider reported it in its own terms (for example `xhigh`).
     *  Display only: it never seeds the next turn's effort. Null for
     *  legacy rows and sessions that never completed a model turn. */
    reasoningEffort: text("reasoning_effort"),
    /** The cwd the session's provider ran in, so an explicit resume reopens the
     *  provider where its transcript lives. Null for legacy rows, which resume
     *  in the default project. */
    workingDir: text("working_dir"),
    /** A fingerprint of the setup the session opened with: its agent's
     *  instructions and identity, and its tools. Null for rows written before
     *  the column existed and for agents that never replace a session on a
     *  setup change. */
    setup: text("setup_fingerprint"),
    /** The session that replaced this one in a reset. Null for a session
     *  still active, completed another way, or replaced before the column
     *  existed. */
    supersededBy: text("superseded_by"),
    /** Why the reset replaced it: setup, idle, daily or working_dir. */
    supersededFor: text("superseded_for"),
    /** The handoff the session it replaced wrote for it in a renewal. Null
     *  for a session that no renewal handoff started. */
    handoff: text("handoff"),
    /** How many tokens the provider's context held at the session's last
     *  turn that reported it. Null until one does. */
    contextTokens: integer("context_tokens"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastActiveAt: integer("last_active_at", { mode: "timestamp" }).notNull(),
    status: text("status", {
      enum: ["active", "completed", "error"],
    }).notNull(),
  },
  (table) => [index("idx_sessions_chat").on(table.chatId)],
);

// Provider-native history anchor for one successfully completed Rome turn.
// The checkpoint id is intentionally opaque to core persistence: Codex stores
// its app-server turn id, while Claude stores the final top-level assistant
// message UUID. Fork callers use it to branch at the selected turn instead of
// implicitly branching from the model thread's current head.
export const sessionTurnCheckpoints = sqliteTable(
  "session_turn_checkpoints",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    provider: text("provider").notNull(),
    modelThreadId: text("provider_thread_id").notNull(),
    checkpointId: text("checkpoint_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.turnId] })],
);

/**
 * The tier each turn ran at, written once when it starts. A retry, a
 * reminder or a recovery reads the record of the turn it carries on
 * (docs/design/access.md).
 */
export const turnTiers = sqliteTable("turn_tiers", {
  turnId: text("turn_id").primaryKey(),
  sessionId: text("session_id").notNull(),
  tier: text("tier").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * The persons an earlier build kept, each with how close they were to the
 * guardian. Nothing writes it. The startup step in
 * `access/application/backfill-members.ts` reads which row is the guardian, to
 * carry that person's `links` to the guardian in Identity. Kept, with `links`
 * and `dismissed_accounts`, until a migration drops them.
 */
export const persons = sqliteTable("persons", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  bondLevel: text("bond_level", {
    enum: ["guardian", "inner-circle", "acquaintance", "other"],
  }).notNull(),
  profilePath: text("profile_path"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * Which `persons` row each account belonged to in an earlier build, by the
 * platform and the platform's own id (docs/domains/chats.md#account). Nothing
 * writes it. Startup reads the guardian's rows into Identity.
 */
export const links = sqliteTable(
  "links",
  {
    id: text("id").primaryKey(),
    personId: text("person_id")
      .references(() => persons.id)
      .notNull(),
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
    /** Set where the account was an agent's, acting for the person. */
    delegate: integer("delegate", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    // One account belonged to exactly one person.
    uniqueIndex("idx_links_account").on(table.platform, table.accountId),
  ],
);

/** The accounts the guardian, in an earlier build, decided belong to nobody.
 *  Nothing reads or writes it. */
export const dismissedAccounts = sqliteTable(
  "dismissed_accounts",
  {
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.platform, table.accountId] })],
);

/**
 * The persons Rome knows, one row each (docs/design/identity.md).
 * Nothing here knows who is a member.
 */
export const identities = sqliteTable("identities", {
  id: text("id").primaryKey(),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * Which person each account belongs to (docs/design/identity.md).
 * Keyed by the account, so one account belongs to at most one person.
 */
export const identityAccounts = sqliteTable(
  "identity_accounts",
  {
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
    identityId: text("identity_id")
      .notNull()
      .references(() => identities.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    // Only connecting it to Rome says that it is theirs. A row older than this column
    // is false, except for a second connected account.
    byConnecting: integer("by_connecting", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.platform, table.accountId] }),
    index("idx_identity_accounts_identity").on(table.identityId),
  ],
);

/**
 * Open codes for adding an account to a person (docs/design/identity.md).
 * Keyed by a hash of the code, never the code. One row per person: a new code
 * replaces the earlier one, and deleting the person deletes their row.
 */
export const accountCodes = sqliteTable(
  "account_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => identities.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp" }),
  },
  (table) => [uniqueIndex("idx_account_codes_person").on(table.personId)],
);

/**
 * The members: each person with a role in this Rome (docs/design/access.md).
 * Deleting the person deletes their row. The partial unique index holds the
 * Rome to one guardian.
 */
export const members = sqliteTable(
  "members",
  {
    identityId: text("identity_id")
      .primaryKey()
      .references(() => identities.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["guardian", "member"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_members_one_guardian").on(table.role).where(sql`${table.role} = 'guardian'`),
  ],
);

/**
 * The installations someone trusted, by id, and when. Trust is a decision a
 * person makes, and nothing else holds it (docs/design/access.md, behavior
 * 11). Callers pass only the id Rome Cloud gives each binding, never the
 * platform's id for the place, so a row whose installation Rome has left
 * trusts nothing (docs/design/connections.md, Installation). Nothing points
 * at a row.
 */
export const trustedInstallations = sqliteTable("trusted_installations", {
  installationId: text("installation_id").primaryKey(),
  trustedAt: integer("trusted_at", { mode: "timestamp" }).notNull(),
});

/**
 * What a platform says about an account: its display name, handle and avatar
 * (docs/domains/chats.md#account-profile). A cache Chats keeps, keyed by the
 * account itself, the platform and the platform's own id. It has no id of its
 * own and nothing points at it, so a row can be dropped and learned again from
 * the platform without losing anything else.
 */
export const accountProfiles = sqliteTable(
  "account_profiles",
  {
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
    displayName: text("display_name"),
    handle: text("handle"),
    avatarUrl: text("avatar_url"),
    // Where the row was learned. A platform's address book outranks the name a
    // sender put on a message and the name a grant reported for Rome's own
    // account, so neither overwrites a row the address book wrote.
    source: text("source", { enum: ["address_book", "message", "connection"] }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.platform, table.accountId] })],
);

// A durable mirror of the WhatsApp contact list, chats, and recent message
// history, fed by Baileys' history sync (`messaging-history.set`) on connect
// and kept current by the ongoing `contacts.*` / `chats.*` / `messages.upsert`
// events. Deliberately separate from the curated `persons` graph: a WhatsApp
// account can have thousands of contacts, so they live here as a browsable
// address book, and only a contact that becomes a person gets a `persons` row. The
// bridge key is the JID: a private contact's `jid` equals the `channelUserId`
// inbound messages map to, so a promoted contact is recognized on its next
// message with no extra wiring.
//
// `account` in each table is the one of Rome's WhatsApp accounts the row was
// synced from, by WhatsApp's own id for it, or empty when Rome never learned
// which. Rows outlive the account's connection.
export const waContacts = sqliteTable(
  "wa_contacts",
  {
    account: text("account").notNull().default(""),
    // Contact JID — `@s.whatsapp.net` (phone) or `@lid` form, as Baileys reports it.
    jid: text("jid").notNull(),
    phoneNumber: text("phone_number"),
    // Name saved in the guardian's WhatsApp address book.
    name: text("name"),
    // Name the contact set for themselves (push name).
    notify: text("notify"),
    verifiedName: text("verified_name"),
    imgUrl: text("img_url"),
    firstSyncedAt: integer("first_synced_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.account, table.jid] })],
);

export const waChats = sqliteTable(
  "wa_chats",
  {
    account: text("account").notNull().default(""),
    jid: text("jid").notNull(),
    name: text("name"),
    isGroup: integer("is_group", { mode: "boolean" }).notNull().default(false),
    lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
    unreadCount: integer("unread_count"),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.account, table.jid] })],
);

export const waMessages = sqliteTable(
  "wa_messages",
  {
    account: text("account").notNull().default(""),
    // WhatsApp message id (key.id). Unique only within one account's chat,
    // hence the composite primary key.
    id: text("id").notNull(),
    chatJid: text("chat_jid").notNull(),
    // Author JID. For groups this is the participant; for private chats it is
    // the remote party (or the guardian when fromMe).
    senderJid: text("sender_jid"),
    fromMe: integer("from_me", { mode: "boolean" }).notNull().default(false),
    timestamp: integer("timestamp", { mode: "timestamp" }).notNull(),
    // 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'reaction' | 'other'.
    type: text("type"),
    text: text("text"),
    hasMedia: integer("has_media", { mode: "boolean" }).notNull().default(false),
    pushName: text("push_name"),
    // For a reaction row, the id of the message it reacts to (`text` holds the
    // emoji). Null for every other type.
    reactsToId: text("reacts_to_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    // The account last in the key, and not in the chat index: a contact's
    // history spans Rome's accounts.
    primaryKey({ columns: [table.chatJid, table.id, table.account] }),
    index("idx_wa_messages_chat_ts").on(table.chatJid, table.timestamp),
    index("idx_wa_messages_account_ts").on(table.account, table.timestamp),
  ],
);

// A durable mirror of the LinkedIn messaging inbox, fed by the LinkedIn
// connection's opencli poller (`linkedin inbox` listings + per-thread
// `thread-snapshot` reads). Same shape of concern as the wa_* mirror: a
// browsable message store separate from the curated `persons` graph.
// `last_message_at`/`last_message_preview` double as the poller's sync
// watermark — a thread is re-snapshotted when its inbox listing moves past
// them; `last_synced_at` records the last completed snapshot.
export const linkedinThreads = sqliteTable(
  "linkedin_threads",
  {
    account: text("account").notNull().default(""),
    // Opaque LinkedIn thread id (the id inside the messaging thread URL).
    threadId: text("thread_id").notNull(),
    threadUrl: text("thread_url").notNull(),
    // Counterparty display name as the inbox listing reports it.
    personName: text("person_name"),
    // The raw conversation title from the thread snapshot — groups only; null
    // for 1:1 threads. (Not the snapshot's `conversation_name` display ladder,
    // which folds counterparty names in and is useless as a group signal.)
    conversationName: text("conversation_name"),
    // LinkedIn's own group flag from the thread snapshot; null until the first
    // snapshot reports it (inbox listings carry no group information).
    isGroup: integer("is_group", { mode: "boolean" }),
    // Deliberately no participant_count column. How many people are on a thread
    // is counted from `linkedin_thread_participants` when it is read, so the
    // membership and its size are one fact and cannot drift apart. The snapshot
    // still reports a count; the mirror no longer keeps a second copy of it.
    lastMessagePreview: text("last_message_preview"),
    lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
    unread: integer("unread", { mode: "boolean" }).notNull().default(false),
    // 'member' | 'organization' | … as the inbox listing reports it.
    counterpartyType: text("counterparty_type"),
    // LinkedIn inbox categories, e.g. 'INBOX,PRIMARY_INBOX'.
    category: text("category"),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp" }),
    // When this thread's membership was last read from LinkedIn. The participant
    // tables are a cache of a pull-only mirror, so a reader has to be able to
    // tell how old the set is. Null means the membership has never been read
    // authoritatively — including a thread seeded from stored messages, where
    // senders alone cannot prove membership and a lurker is invisible.
    participantsLastReadAt: integer("participants_last_read_at", { mode: "timestamp" }),
    firstSyncedAt: integer("first_synced_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.threadId, table.account] })],
);

export const linkedinMessages = sqliteTable(
  "linkedin_messages",
  {
    account: text("account").notNull().default(""),
    // LinkedIn message id. Unique only within a thread, hence the composite
    // primary key with threadId.
    messageId: text("message_id").notNull(),
    threadId: text("thread_id").notNull(),
    // Null when LinkedIn reported no delivery time for the message.
    sentAt: integer("sent_at", { mode: "timestamp" }),
    senderName: text("sender_name"),
    senderProfileUrl: text("sender_profile_url"),
    senderHeadline: text("sender_headline"),
    // 'member' | 'organization' | 'agent' | 'custom'.
    senderType: text("sender_type"),
    senderIsSelf: integer("sender_is_self", { mode: "boolean" }).notNull().default(false),
    text: text("text"),
    // InMail subject line, when present.
    subject: text("subject"),
    reactionCount: integer("reaction_count"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.messageId, table.account] }),
    index("idx_linkedin_messages_thread_sent").on(table.threadId, table.sentAt),
  ],
);

// One row per LinkedIn account seen in a thread's participant list. Person-level
// facts live here rather than on the membership row so a name or headline is
// stored once, not once per thread the person appears in.
export const linkedinParticipants = sqliteTable(
  "linkedin_participants",
  {
    account: text("account").notNull().default(""),
    // LinkedIn member id, bare (`ACoAA…`) — no urn: prefix and no profile URL —
    // so it matches `links.account_id` for `platform = "linkedin"`
    // and a mirrored participant can be promoted into `persons` with no
    // translation step.
    participantId: text("participant_id").notNull(),
    name: text("name"),
    headline: text("headline"),
    profileUrl: text("profile_url"),
    // 'member' | 'organization' | 'agent' | 'custom', as the snapshot reports it.
    type: text("type"),
    // True for the row of `account` itself.
    isSelf: integer("is_self", { mode: "boolean" }).notNull().default(false),
    // Profile freshness is account-scoped rather than thread-scoped: the same
    // LinkedIn account can appear in many conversations.
    lastSuccessfulSyncAt: integer("last_successful_sync_at", { mode: "timestamp" }),
    profileSyncFailureCount: integer("profile_sync_failure_count").notNull().default(0),
    profileSyncRetryAt: integer("profile_sync_retry_at", { mode: "timestamp" }),
    firstSyncedAt: integer("first_synced_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.participantId, table.account] })],
);

// Thread membership: which accounts belong to which thread. Rows carry no
// person-level facts — those live once on `linkedin_participants`.
export const linkedinThreadParticipants = sqliteTable(
  "linkedin_thread_participants",
  {
    account: text("account").notNull().default(""),
    threadId: text("thread_id").notNull(),
    participantId: text("participant_id").notNull(),
    firstSyncedAt: integer("first_synced_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.participantId, table.account] }),
    // The primary key already serves thread → participants; this index serves
    // the reverse lookup, participant → the threads they are in.
    index("idx_linkedin_thread_participants_participant").on(table.participantId),
  ],
);

export const sentinelLog = sqliteTable("sentinel_log", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  /** The channel the message arrived on, as it was named then. */
  channel: text("channel").notNull(),
  /** The sender's account: this platform and `channel_user_id`, its id there.
   *  Written when the entry is, so nothing reads `channel` to find it. */
  platform: text("platform").notNull(),
  channelUserId: text("channel_user_id").notNull(),
  displayName: text("display_name"),
  threadId: text("thread_id"),
  text: text("text"),
  action: text("action", {
    enum: ["replied", "ignored", "escalated"],
  }).notNull(),
  response: text("response"),
  reviewed: integer("reviewed", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const approvals = sqliteTable(
  "approvals",
  {
    id: text("id").primaryKey(),
    type: text("type", { enum: APPROVAL_TYPES }).notNull(),
    status: text("status", { enum: APPROVAL_STATUSES }).notNull(),
    executionState: text("execution_state", { enum: APPROVAL_EXECUTION_STATES })
      .notNull()
      .default("idle"),
    requestedBy: text("requested_by").notNull(),
    description: text("description").notNull(),
    payload: text("payload", { mode: "json" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    resolvedBy: text("resolved_by"),
    executedAt: integer("executed_at", { mode: "timestamp" }),
    executionError: text("execution_error"),
  },
  (table) => [
    // A chat's approvals are found by the chat their payload names: one copy
    // of that fact, indexed where it is.
    index("idx_approvals_thread").on(
      sql`json_extract(${table.payload}, '$.channelContext.threadId')`,
    ),
  ],
);

// Private to Connections. Watch records can contain webhook signing secrets.
export const watchState = sqliteTable(
  "watch_state",
  {
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    value: text("value", { mode: "json" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.key] })],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// Guardian-entered named values ("App keys" in Settings → Connections) injected
// into process.env at boot so any installed app can read them. `name` is the
// env var name apps read; `label` is the guardian's human description. Values
// never leave the server through the API — the read surface returns names only.
export const appKeys = sqliteTable("app_keys", {
  name: text("name").primaryKey(),
  label: text("label").notNull(),
  value: text("value").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const policies = sqliteTable("policies", {
  id: text("id").primaryKey(),
  scopeType: text("scope_type").notNull(),
  scopeValue: text("scope_value", { mode: "json" }).notNull(),
  rules: text("rules", { mode: "json" }).notNull(),
  priority: integer("priority").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const guardianAuth = sqliteTable("guardian_auth", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  // Rome Cloud account this seat is bound to. NULL = a local-fallback
  // seat authenticated by passwordHash; set = a cloud-bound seat. The two are not
  // mutually exclusive — passwordHash stays for fallback even when accountId is set.
  accountId: text("account_id"),
  // Email of the bound cloud account, learned from the id_token at cloud login.
  // NULL for local-fallback seats and for seats bound before this column existed
  // (backfilled on their next cloud sign-in). Display/audit only — never used
  // for authentication.
  email: text("email"),
  // Rome Cloud profile picture for the bound account. Cached locally so the
  // dashboard shell can render offline without fetching Cloud on every load.
  avatarUrl: text("avatar_url"),
  onboardingComplete: integer("onboarding_complete", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// The last Rome Cloud profile each visitor signed in with, kept so other
// dashboard people see who sent a chat message. A visitor's own session holds
// the same fields, but only in their cookie. Never used to sign anyone in. A
// member's message on a platform is theirs as the account their email last
// signed in with here (access/application/account-entry.ts). A sign-in
// overwrites the row.
export const visitorProfiles = sqliteTable("visitor_profiles", {
  accountId: text("account_id").primaryKey(),
  email: text("email").notNull(),
  avatarUrl: text("avatar_url"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/** What an OAuth attempt was started for: connecting a provider, or signing
 *  in to Rome. */
export type OAuthAttemptIntent = "connect" | "sign-in";

export const oauthPendingAttempts = sqliteTable(
  "oauth_pending_attempts",
  {
    state: text("state").primaryKey(),
    provider: text("provider").notNull(),
    tenant: text("tenant").notNull(),
    callbackOrigin: text("callback_origin").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    consumedAt: integer("consumed_at", { mode: "timestamp" }),
    // What the attempt was started for, `connect` or `sign-in`, decided when it
    // started so a session that changes during the round trip cannot change
    // it. Null for an attempt started before Rome recorded it.
    intent: text("intent").$type<OAuthAttemptIntent>(),
  },
  (table) => [index("idx_oauth_pending_attempts_expires_at").on(table.expiresAt)],
);

export const webchatProjects = sqliteTable("webchat_projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  path: text("path").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  archivedAt: integer("archived_at", { mode: "timestamp" }),
});

// A thin, source-agnostic binding registry: which project is linked to which
// source type, plus an opaque per-source `project_link_extra` payload the owning
// source defines and interprets. The source's native store (for git, `.git` +
// the remote) is the source of truth for operational state — this table only
// records the binding + the source's small persisted bag. A future non-git
// source needs no schema change.
export const projectSyncLinks = sqliteTable("project_sync_links", {
  id: text("id").primaryKey(),
  projectPath: text("project_path").notNull().unique(),
  projectLinkType: text("project_link_type").notNull(),
  projectLinkExtra: text("project_link_extra", { mode: "json" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * Whether a `rome_sessions` row is a guardian chat: a channel row whose
 * session is a speaker in a dashboard chat. The chat indexes below use it as
 * their WHERE, and `isWebchatChat` in `db/session-kind.ts` is the same text,
 * which is what lets SQLite page the sidebar off them. That needs the
 * constants inlined rather than bound.
 */
export function webchatChatWhere(table: { type: SQLiteColumn; chatPlatform: SQLiteColumn }) {
  return sql`(${table.type} = 'channel' and ${table.chatPlatform} = 'webchat')`;
}
/** A chat's instructions as builds before chat memory files stored them. */
export interface StoredChatInstructions {
  notes?: string;
  decisions?: { text: string; source: string; scope?: string; taskId?: string; at: string }[];
}

export const romeSessions = sqliteTable(
  "rome_sessions",
  {
    id: text("id").primaryKey(),
    ownerKey: text("owner_key"),
    name: text("name").notNull(),
    personaId: text("persona_id"),
    largeModelSelection: text("large_model_selection"),
    // Who set large_model_selection: `owner` from the model menu or a first
    // message that named a model, `auto` when Rome picked it, as for a
    // Concierge chat's default. `kept` is Rome's pick that stays on its
    // provider: the guardian switched only this chat, or changed the default
    // without moving existing chats. NULL for selections made before this was
    // kept. A change of the default moves only `auto` ones.
    largeModelSelectionBy: text("large_model_selection_by").$type<ModelSelectionBy>(),
    // The reasoning effort a message to the chat runs at when it names none,
    // such as the brief and follow-ups the Concierge sends a task chat. NULL
    // takes the dashboard's setting.
    reasoningEffort: text("reasoning_effort"),
    projectName: text("project_name").notNull().default(DEFAULT_WEBCHAT_PROJECT_NAME),
    projectPath: text("project_path"),
    // Folder on a rome-node device the chat works in, set only when the chat
    // is created. NULL for every chat without one and every other session type.
    deviceFolder: text("device_folder", { mode: "json" }).$type<StoredDeviceFolder>(),
    // A topic chat's working folders, the places its tasks can work in, as
    // its Settings and the Concierge's topic_update set them. NULL for every
    // other chat, and for a topic chat with none.
    workingFolders: text("working_folders", { mode: "json" }).$type<WorkingFolder[]>(),
    // What a Concierge chat's memory file held before there was one. Only the
    // move to the file reads it (src/concierge/chat-memory-backfill.ts);
    // nothing writes it, and it goes in a later release.
    chatInstructions: text("chat_instructions", { mode: "json" }).$type<StoredChatInstructions>(),
    // The rome-node device the guardian asked from when the Concierge last
    // handed this task chat work, so the task's live reads ask that device.
    // NULL for every other chat, and for a task started with no device.
    askingDeviceId: text("asking_device_id"),
    // Agent the session is bound to. NULL means the default "main" agent.
    // Locked on first turn so the session can't switch agents mid-thread.
    agentName: text("agent_name"),
    // Distinguishes top-level webchat, handoff child sessions, first-class
    // subagent sessions, external channels, and action/background agent runs.
    type: text("type").notNull().default("webchat"),
    sourceChannel: text("source_channel"),
    sourceThreadId: text("source_thread_id"),
    sourceThreadName: text("source_thread_name"),
    sourceThreadType: text("source_thread_type"),
    // Versioned policy overrides for channel conversations. Agent routing is
    // intentionally not duplicated here; agentName is its canonical column.
    channelSettings: text("channel_settings", { mode: "json" }).$type<StoredChatSettings>(),
    triggerKind: text("trigger_kind"),
    triggerName: text("trigger_name"),
    triggerActionName: text("trigger_action_name"),
    triggerExecutionId: text("trigger_execution_id"),
    rootActionExecutionId: text("root_action_execution_id"),
    parentActionExecutionId: text("parent_action_execution_id"),
    // Parent relation for fork and subagent sessions. For a subagent,
    // parentTurnId is the Parent turn that originally created the Child
    // session; resumed Child turns carry their exact Parent turn in runtime
    // lifecycle data and the Parent tool_result.
    parentSessionId: text("parent_session_id"),
    parentTurnId: text("parent_turn_id"),
    // JSON handback contract for a 'handoff' session, set at mint time
    // (e.g. `{"schema": {...}, "validate": "workflow_validate"}`). Drives the
    // session's conversational handback tools; NULL for plain chats and
    // contract-less handoffs.
    handoffSpec: text("handoff_spec"),
    // Reversible soft-hide for top-level webchat sessions. NULL = not archived
    // (every existing/other-typed row reads as such). Additive + nullable, and
    // scoped in code to type='webchat' — no other session type sets or reads it.
    // Mirrors the `webchat_projects.archived_at` precedent above.
    archivedAt: integer("archived_at", { mode: "timestamp" }),
    // Server-owned pin state for top-level guardian chats. The timestamp keeps
    // the state nullable and orders the pins, the latest on top. Moving a pin
    // changes it (movePinnedChat in @rome/api-types/topic-chat-order).
    pinnedAt: integer("pinned_at", { mode: "timestamp" }),
    // The app a Concierge topic chat is with (docs/domains/chats.md#app-chat),
    // set when the chat is started and never changed. NULL for every other chat.
    appId: text("app_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    activityAt: integer("activity_at", { mode: "timestamp" }).notNull(),
    lastSeenActivityAt: integer("last_seen_activity_at", { mode: "timestamp" }),
    // The chat this row's session is one of Rome's speakers in, its platform,
    // and the platform's thread id when the speaker is in a thread. Null on rows that are
    // not chats (subagent, fork, action runs). Vocabulary: docs/domains/chats.md.
    // Nothing writes or reads them until the Chats switch.
    chatId: integer("chat_id"),
    chatPlatform: text("chat_platform"),
    threadId: text("thread_id"),
    // The one of Rome's accounts this speaker speaks as: the channel's platform
    // account, else the channel's name, and `agent:<name>` on the dashboard.
    accountId: text("account_id"),
  },
  (table) => [
    index("idx_rome_sessions_chat").on(table.chatId, table.threadId),
    index("idx_rome_sessions_owner_key").on(table.ownerKey),
    index("idx_rome_sessions_project_path").on(table.projectPath),
    // Sidebar paging for guardian chats. See `webchatChatWhere`.
    index("idx_rome_sessions_chat_activity")
      .on(table.activityAt, table.createdAt, table.id)
      .where(webchatChatWhere(table)),
    index("idx_rome_sessions_chat_project_activity")
      .on(table.projectPath, table.activityAt, table.createdAt, table.id)
      .where(webchatChatWhere(table)),
    index("idx_rome_sessions_source_channel").on(table.sourceChannel),
    index("idx_rome_sessions_source_thread").on(table.sourceChannel, table.sourceThreadId),
    index("idx_rome_sessions_channel_address")
      .on(table.sourceChannel, table.sourceThreadId)
      .where(
        sql`${table.type} = 'channel' AND ${table.sourceChannel} IS NOT NULL AND ${table.sourceThreadId} IS NOT NULL`,
      ),
    index("idx_rome_sessions_parent_session").on(table.parentSessionId),
  ],
);

// Chats' record of a chat: one row per place, however many of Rome's accounts
// are in it. Vocabulary: docs/domains/chats.md#chat.
export const chats = sqliteTable(
  "chats",
  {
    // AUTOINCREMENT, so a deleted chat's id is never handed out again.
    id: integer("id").primaryKey({ autoIncrement: true }),
    platform: text("platform").notNull(),
    // The adapter's key for the chat, unique on its platform: the platform's
    // group id, or both ends of a direct message (connections/chat-ids.ts). The
    // dashboard keys a chat by its first speaker's session id. Chats compares it and
    // never reads it.
    key: text("key").notNull(),
    kind: text("kind").notNull(), // 'dm' | 'group'
    name: text("name"),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("idx_chats_key").on(table.platform, table.key)],
);

// What was said in a chat, once, whoever heard it. The sender is an account,
// and for Rome's lines also the agent that spoke.
export const chatMessages = sqliteTable(
  "chat_messages",
  {
    // AUTOINCREMENT, so a quote can never come to name a later line that took
    // a deleted line's id.
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    // The adapter's key for the message, unique in its chat: the platform's
    // message id. A redelivery, or a group message heard on two of Rome's
    // accounts, finds its key on record. A dashboard line is keyed by its id.
    key: text("key").notNull(),
    // The platform's thread id; null in the open chat.
    threadId: text("thread_id"),
    senderAccountId: text("sender_account_id"),
    // The agent that said the line. Set on exactly the lines from Rome.
    senderAgent: text("sender_agent"),
    senderName: text("sender_name"),
    text: text("text").notNull(),
    parts: text("parts").notNull(), // JSON array of blocks, as composed
    // The line this one quotes, when Rome holds it.
    replyToMessageId: integer("reply_to_message_id"),
    // The first line of the reply chain this line is in
    // (docs/domains/chats.md#chat-thread). Set when the line is recorded, from
    // the line it quotes, and never changed. Null for a line that quotes
    // nothing: it is its own root.
    rootMessageId: integer("root_message_id"),
    // The emoji the Concierge reacted to the line with
    // (docs/domains/chats.md#reaction); null for none.
    reaction: text("reaction"),
    saidAt: integer("said_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_chat_messages_key").on(table.chatId, table.key),
    // A dashboard line by the id clients know it by, such as a widget's.
    index("idx_chat_messages_by_key").on(table.key),
    // One chat thread's lines.
    index("idx_chat_messages_root").on(table.chatId, table.rootMessageId),
    // A place's lines by time. Within one second lines keep the order they
    // were recorded in.
    index("idx_chat_messages_page").on(table.chatId, table.threadId, table.saidAt, table.id),
  ],
);

// Agents' link from a turn to a chat message: the message prompted the turn,
// was its answer, or was caught up on by it. One row per message per speaker, so
// two of Rome's agents in one group each keep their own.
export const agentTurnMessages = sqliteTable(
  "agent_turn_messages",
  {
    messageId: integer("message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    // Null for a prompt still queued.
    turnId: text("turn_id"),
    role: text("role").notNull(), // 'prompt' | 'answer' | 'seen'
    inputState: text("input_state").$type<AgentInputState>(),
    // The OpenCode model at admission, even if the chat changes its pick before restart.
    inputOpenCodeModel: text("input_opencode_model"),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.sessionId] }),
    index("idx_agent_turn_messages_turn").on(table.sessionId, table.turnId),
  ],
);

// The adapters' address store: where one of Rome's accounts reaches a
// chat, or a thread in it, when the chat's key is not its address, as on a
// platform that gives a direct message an id of its own (Feishu's p2p chat,
// Discord's DM channel). Chats never reads it.
export const chatAddresses = sqliteTable(
  "chat_addresses",
  {
    platform: text("platform").notNull(),
    // Rome's account, by its platform id.
    accountId: text("account_id").notNull(),
    chatKey: text("chat_key").notNull(),
    // The thread the address reaches, or '' for the chat itself.
    threadId: text("thread_id").notNull().default(""),
    address: text("address").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.platform, table.accountId, table.chatKey, table.threadId] }),
    index("idx_chat_addresses_address").on(table.platform, table.accountId, table.address),
  ],
);

/**
 * What the Concierge knows about a task chat that the chat does not: a task
 * is its task chat (docs/domains/chats.md#task), so this table holds one row
 * per task chat, keyed by the chat's id, and nothing the chat already says.
 * The task's name, owner, archive state and creation time are the chat's own.
 * Deleting the chat deletes the row. Times are milliseconds, so "updated
 * after the click" and "dirty before the build" are decided finer than a
 * second.
 */
export const taskChats = sqliteTable("task_chats", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => romeSessions.id, { onDelete: "cascade" }),
  /**
   * The Concierge chat the task reports to, where its results go. Null, or a
   * chat that is gone, is the owner's main chat.
   */
  conciergeChatId: text("concierge_chat_id").references(() => romeSessions.id, {
    onDelete: "set null",
  }),
  /**
   * The Concierge chat message the task points back to, in Chats. Cleared when
   * the message goes. The text is never copied.
   */
  sourceMessageId: integer("source_message_id").references(() => chatMessages.id, {
    onDelete: "set null",
  }),
  /** What the Concierge keeps for its later self about the task. Never shown to the owner. */
  note: text("note"),
  /**
   * How the task is said aloud, such as "查语音第二句不念的事", as the
   * Concierge wrote it when it started the task. A voice conversation names
   * the task's late result by it. Null: none was written.
   */
  spokenName: text("spoken_name"),
  putOffWaitSince: integer("put_off_wait_since"),
  putOffAt: integer("put_off_at", { mode: "timestamp_ms" }),
  putOffUntil: integer("put_off_until", { mode: "timestamp_ms" }),
  /**
   * When the task was stopped. Cleared when new words take the task up again
   * (`resume`).
   */
  stoppedAt: integer("stopped_at", { mode: "timestamp_ms" }),
  /**
   * How the task chat's latest turn ended, or its start failed; or
   * `done_by_owner` beside `stoppedAt` when its owner marked it done. Rome
   * writes it.
   */
  lastOutcome: text("last_outcome", { enum: ["succeeded", "failed", "stopped", "done_by_owner"] }),
  /**
   * Set when the task chat's work ends, cleared once the Concierge reported
   * it. Kept here so a restart still knows a result was never said.
   */
  outcomeUnsaid: integer("outcome_unsaid", { mode: "boolean" }).notNull().default(false),
  /**
   * When the wait that ended the task for no response began, once Rome
   * handled its expiry, so a restart never handles one wait twice.
   */
  expiredWaitAt: integer("expired_wait_at", { mode: "timestamp_ms" }),
  /** Set when the task ended for no response, until a brief listed it. */
  noResponseUnlisted: integer("no_response_unlisted", { mode: "boolean" }).notNull().default(false),
  /**
   * Set when Rome gave up telling the Concierge the task chat's result, so
   * its owner was never told; cleared by the next result.
   */
  reportGivenUp: integer("report_given_up", { mode: "boolean" }).notNull().default(false),
  /**
   * When the task's derived status ended, kept as a fact it follows from
   * changes and cleared if it opens again. The lists age ended rows by it.
   */
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
  /** When Rome last wrote the row: a restart finds the task chats active since. */
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Which Concierge turn took each guardian message of a Concierge chat, and
 * when that turn answered it: its turn ended, or the Concierge answered it
 * with `say`. A message handed on to a newer turn is that turn's from then
 * on. A message whose turn its owner stopped before it answered is told to
 * the next turn once (docs/domains/chats.md#task). A message's status
 * (docs/domains/chats.md#status) is derived from this and from the status of
 * the tasks made for it.
 */
export const conciergeMessageTurns = sqliteTable(
  "concierge_message_turns",
  {
    /** The Concierge chat the message is in. */
    chatId: text("chat_id").notNull(),
    /** The message's key in that chat, as the dashboard names it. */
    messageKey: text("message_key").notNull(),
    /** The turn that took it last. */
    turnId: text("turn_id").notNull(),
    takenAt: integer("taken_at", { mode: "timestamp_ms" }).notNull(),
    /** Null while its turn has not answered it. */
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
    /**
     * Set when its owner stopped the turn before it answered, until the next
     * Concierge turn in the chat is told not to act on it.
     */
    stoppedUntold: integer("stopped_untold", { mode: "boolean" }).notNull().default(false),
    /**
     * When its turn started to show it working: it called a working tool, or
     * ran 5 seconds without answering it. Null while it has not.
     */
    workingAt: integer("working_at", { mode: "timestamp_ms" }),
    /** Set when the turn that took it failed, by an error or a crash, before it answered it. */
    turnFailed: integer("turn_failed", { mode: "boolean" }).notNull().default(false),
    /**
     * Set when its turn reacted to it: the turn handled it so, and shows it
     * neither working nor failed. It is the turn's, so it goes with it.
     */
    reacted: integer("reacted", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.messageKey] }),
    index("idx_concierge_message_turns_turn").on(table.chatId, table.turnId),
  ],
);

/**
 * The tasks made for each guardian message of a Concierge chat: the tasks it
 * started, and the ones its words were passed on to. A row goes with its task.
 */
export const conciergeMessageTasks = sqliteTable(
  "concierge_message_tasks",
  {
    taskChatId: text("task_chat_id")
      .notNull()
      .references(() => taskChats.sessionId, { onDelete: "cascade" }),
    chatId: text("chat_id").notNull(),
    messageKey: text("message_key").notNull(),
    /** The order it was made in, raised each time it is made again: a task follows its highest. */
    seq: integer("seq").notNull().default(0),
    /**
     * How the task ended for this message once it ended with its result told,
     * after which the task's later work leaves the message alone; null while
     * the message follows it.
     */
    endedAs: text("ended_as"),
  },
  (table) => [
    primaryKey({ columns: [table.taskChatId, table.chatId, table.messageKey] }),
    index("idx_concierge_message_tasks_message").on(table.chatId, table.messageKey),
  ],
);

/**
 * Events from what the Concierge follows that its triage kept. An `important`
 * one goes to the Concierge after its batch. Only the triage's one-line
 * description is kept, never the event's text. An important row is owed until
 * it was offered, so a restart loses none.
 */
export const conciergeFollowItems = sqliteTable(
  "concierge_follow_items",
  {
    id: text("id").primaryKey(),
    /** The event's stable id from its connection, so a repeat is kept once per owner. */
    eventId: text("event_id").notNull(),
    recordKey: text("record_key"),
    /**
     * Whose follow kept it: "guardian" or "visitor:<account>". The same event
     * followed by two people is kept, and told, once for each.
     */
    ownerKey: text("owner_key").notNull().default("guardian"),
    source: text("source").notNull(),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    decision: text("decision", { enum: ["important", "digest"] }).notNull(),
    triageStatus: text("triage_status", { enum: ["ok", "failed", "missing", "unsure", "unknown"] })
      .notNull()
      .default("unknown"),
    /** Why triage decided so, in one line. */
    reason: text("reason").notNull(),
    /** What happened, in one line, as triage wrote it. */
    line: text("line").notNull(),
    url: text("url"),
    /**
     * The Concierge chat its follow reported to when triage kept it. Null is
     * the guardian's main chat. No reference: a chat that is gone reports to
     * its owner's main chat.
     */
    chatId: text("chat_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** Set once an important item went to the Concierge, or the hourly cap skipped it. */
    offeredAt: integer("offered_at", { mode: "timestamp_ms" }),
    /** Set once the item was delivered for good, so no brief tells it. Named for the digest of earlier builds. */
    digestedAt: integer("digested_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("idx_concierge_follow_items_owner_event").on(table.ownerKey, table.eventId),
    index("idx_concierge_follow_items_digest").on(table.digestedAt),
    index("idx_concierge_follow_items_owner_clock").on(table.ownerKey, table.createdAt),
  ],
);

/**
 * Every event Following received, one row per owner. It waits for triage until
 * `triagedAt` is set, so a restart loses none. After that the row only marks
 * the event as seen, and `event` is cleared.
 */
export const conciergeFollowInbox = sqliteTable(
  "concierge_follow_inbox",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    ownerKey: text("owner_key").notNull(),
    eventId: text("event_id").notNull(),
    event: text("event", { mode: "json" }).$type<Record<string, unknown>>(),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
    triagedAt: integer("triaged_at", { mode: "timestamp_ms" }),
    /** What triage decided. A brief leaves out what it ignored. Null while the event waits. */
    decision: text("decision", { enum: ["important", "digest", "ignore"] }),
  },
  (table) => [
    uniqueIndex("idx_concierge_follow_inbox_owner_event").on(table.ownerKey, table.eventId),
    index("idx_concierge_follow_inbox_triaged").on(table.triagedAt, table.receivedAt),
  ],
);

export const webchatWorkspaceLayouts = sqliteTable("webchat_workspace_layouts", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => romeSessions.id, { onDelete: "cascade" }),
  layout: text("layout").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// A public, login-free read-only snapshot of selected turns from a chat. The
// primary key IS the bearer token (an unguessable nanoid), so the link is the
// credential — anyone with it can read the snapshot until it's revoked. The
// snapshot is frozen at share time (chat content never updates), but app widgets
// it references render live (their public access is governed separately by
// `publicAccess.allowedApps`, not by this row). `sessionId` ties the share to
// its source chat: deleting that chat deletes its shares too (otherwise a live
// link would be left unrevokable, since shares are only listed per session). A
// non-NULL `revokedAt` = soft-deleted ⇒ the public read returns 404.
export const sharedChats = sqliteTable(
  "shared_chats",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    title: text("title").notNull(),
    // JSON ChatShareSnapshot: the selected turns' ChatMessage[] (parent + any
    // handoff child sessions, each tagged with its sessionId) plus per-trace
    // prebuilt TraceSnapshots, so the public renderer needs no app/agent
    // resolver at read time. Its `files` are the copies the link carries
    // (`ChatShareFileCopy`, webchat/shared-files.ts).
    snapshot: text("snapshot").notNull(),
    // JSON WidgetPlacement[] — the source session's workspace layout, frozen
    // with `type: "desktop"` (browser/noVNC) stripped (it can't be scoped to a
    // share). Drives the public read-only widget strip.
    layout: text("layout").notNull().default("[]"),
    // The source session's project (relative dir under the projects root). The
    // public projects file browser is scoped to THIS directory, not the whole
    // root — so a share exposes one project's files, never every project. NULL
    // ⇒ the session had no project ⇒ public `/projects/*` reads 404.
    projectPath: text("project_path"),
    // What the link opens: turns of the chat, or one of its outputs, whose
    // `snapshot` is then a `SharedFileSnapshot` (webchat/shared-files.ts).
    kind: text("kind", { enum: ["chat", "file"] })
      .notNull()
      .default("chat"),
    // How the link reads what it opens. Every link today opens a copy made
    // when it was shared or last updated; a link that reads live would read
    // differently, and nothing else would change.
    mode: text("mode", { enum: ["snapshot"] })
      .notNull()
      .default("snapshot"),
    // The file a file link copies, as the chat's outputs name it: a file has
    // at most one live link, which sharing it again updates.
    sourceKey: text("source_key"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp" }),
  },
  (table) => [
    index("idx_shared_chats_session_id").on(table.sessionId),
    uniqueIndex("idx_shared_chats_live_source")
      .on(table.sourceKey)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

export const actionExecutions = sqliteTable(
  "action_executions",
  {
    id: text("id").primaryKey(),
    rootExecutionId: text("root_execution_id").notNull(),
    actionName: text("action_name").notNull(),
    actionType: text("action_type"), // "system" | "custom"
    status: text("status", {
      enum: ["running", "success", "error", "pending_approval", "cancelled"],
    }).notNull(),
    args: text("args", { mode: "json" }),
    error: text("error"),
    durationMs: integer("duration_ms"),
    initiator: text("initiator"),
    // Authenticated session identity accountable for this execution (a
    // `SessionActor` — guardian / visitor / anonymous), resolved host-side at the
    // HTTP/WS boundary and inherited down the execution chain. NULL = no
    // accountable session anywhere in the chain (agent-autonomous, routine,
    // webhook, startup). Orthogonal to `initiator`, which names the triggering
    // mechanism.
    actor: text("actor", { mode: "json" }),
    parentId: text("parent_id"),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    cancelRequestedAt: integer("cancel_requested_at", { mode: "timestamp" }),
    cancellationReason: text("cancellation_reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    // The usage reporter pages through finished root executions in this order.
    index("idx_action_executions_finished").on(table.finishedAt, table.id),
  ],
);

// Usage events waiting for delivery to Rome Cloud. A row leaves once Rome
// Cloud answers for it. Contract: docs/concepts/rome-cloud.md#usage-reporting.
export const usageOutbox = sqliteTable(
  "usage_outbox",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    type: text("type").$type<UsageEvent["type"]>().notNull(),
    eventId: text("event_id").notNull(),
    payload: text("payload", { mode: "json" }).$type<UsageEvent>().notNull(),
    /** Fingerprint of the instance credential the event was recorded under. */
    credential: text("credential").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [uniqueIndex("idx_usage_outbox_event").on(table.type, table.eventId)],
);

export const webhookInvocations = sqliteTable(
  "webhook_invocations",
  {
    executionId: text("execution_id").primaryKey(),
    actionName: text("action_name").notNull(),
    args: text("args", { mode: "json" }),
    callbackUrl: text("callback_url"),
    status: text("status", {
      enum: ["accepted", "running", "success", "error", "pending_approval", "cancelled"],
    }).notNull(),
    result: text("result", { mode: "json" }),
    error: text("error"),
    callbackStatus: text("callback_status", {
      enum: ["not_requested", "pending", "succeeded", "failed"],
    }).notNull(),
    callbackAttemptedAt: integer("callback_attempted_at", { mode: "timestamp" }),
    callbackDeliveredAt: integer("callback_delivered_at", { mode: "timestamp" }),
    callbackResponseStatus: integer("callback_response_status"),
    callbackError: text("callback_error"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
  },
  (table) => [
    index("idx_webhook_invocations_created_at").on(table.createdAt),
    index("idx_webhook_invocations_action_name").on(table.actionName),
  ],
);

// turnId groups all rows produced by a single agent turn (user prompt +
// assistant reply + trace). Read path orders by the group's earliest
// createdAt, then by createdAt within the group, so concurrent turns A and B
// render as user-A / assistant-A / trace-A / user-B / assistant-B / trace-B
// even if turn B's user row was inserted before turn A's reply rows.
// NULL is allowed for legacy rows and out-of-band inserts (each treated as a
// singleton group ordered solely by createdAt).
export const romeAgentMessages = sqliteTable(
  "rome_agent_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id"),
    traceArchiveId: text("trace_archive_id"),
    inputState: text("input_state").$type<AgentInputState>(),
    // The OpenCode model at admission, even if the chat changes its pick before restart.
    inputOpenCodeModel: text("input_opencode_model"),
    actor: text("actor", { mode: "json" }).$type<SessionActor>(),
    role: text("role").notNull(), // 'user' | 'assistant' | 'notification' | 'trace'
    content: text("content").notNull(), // JSON array of blocks
    platformMessageId: text("platform_message_id"),
    senderId: text("sender_id"),
    senderName: text("sender_name"),
    replyToPlatformMessageId: text("reply_to_platform_message_id"),
    contextInjectedTurnId: text("context_injected_turn_id"),
    triggerKind: text("trigger_kind"),
    triggerName: text("trigger_name"),
    triggerActionName: text("trigger_action_name"),
    triggerExecutionId: text("trigger_execution_id"),
    rootActionExecutionId: text("root_action_execution_id"),
    parentActionExecutionId: text("parent_action_execution_id"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    costUsd: real("cost_usd"),
    // A trace row's TraceSummary as JSON, kept once its turn has ended so a
    // chat page reads it instead of parsing the trace's blocks. Writing a
    // block to the trace clears it, and the next read makes it again.
    traceSummary: text("trace_summary"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("idx_rome_agent_messages_session_id").on(table.sessionId),
    index("idx_rome_agent_messages_turn_id").on(table.turnId),
    index("idx_rome_agent_messages_trace_archive")
      .on(table.traceArchiveId)
      .where(sql`${table.traceArchiveId} IS NOT NULL`),
    index("idx_rome_agent_messages_role_created_at").on(table.role, table.createdAt),
    // A session's newest trace, for the sidebar's lastTurnFailed. Without it
    // SQLite walks the role index across every session's traces.
    index("idx_rome_agent_messages_session_trace")
      .on(table.sessionId, table.createdAt)
      .where(sql`${table.role} = 'trace'`),
    index("idx_rome_agent_messages_platform_message")
      .on(table.sessionId, table.platformMessageId)
      .where(sql`${table.platformMessageId} IS NOT NULL`),
  ],
);

// The platform messages a message row stands for besides its own
// platform_message_id. A reply the platform shows as several messages is one
// row, and a quote of any of them reaches it. Not a FK, as with the trace
// blocks below: session-scoped deletes remove these rows explicitly.
export const romeAgentMessagePlatformIds = sqliteTable(
  "rome_agent_message_platform_ids",
  {
    sessionId: text("session_id").notNull(),
    platformMessageId: text("platform_message_id").notNull(),
    // The rome_agent_messages row the platform message belongs to.
    messageId: text("message_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.platformMessageId] })],
);

export const romeTraceArchives = sqliteTable(
  "rome_trace_archives",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    status: text("status", { enum: ["exported", "stored", "pruned", "discarded"] }).notNull(),
    location: text("location").notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    manifest: text("manifest"),
    blockCount: integer("block_count").notNull(),
    messageCount: integer("message_count").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    storedAt: integer("stored_at", { mode: "timestamp" }),
    prunedAt: integer("pruned_at", { mode: "timestamp" }),
  },
  (table) => [index("idx_rome_trace_archives_session").on(table.sessionId)],
);

// SQL reads these for usage, model, status and subagent rollups. Any SQL that
// reads block types from old sessions must use one of these.
export const ARCHIVE_KEEP_BLOCK_TYPES = [
  "result",
  "error",
  "turn_end",
  "subagent_start",
  "subagent_result",
] as const;

// Append-only storage for trace content, avoiding the O(N²) cost of storing
// the whole trace as one JSON array on the role='trace' rome_agent_messages
// row and re-serializing it after every agent event — that multi-megabyte
// synchronous rewrite on the main event loop stalls every HTTP request while
// a long turn streams. The trace message row stays a stub (content '[]',
// accounting columns updated incrementally) and each trace block is appended
// here as its own row. Readers merge block rows back into the legacy
// JSON-array shape; traces persisted before this table existed still carry
// their full content on the message row and are served from there unchanged.
export const romeAgentTraceBlocks = sqliteTable(
  "rome_agent_trace_blocks",
  {
    // The role='trace' rome_agent_messages row this block belongs to. Not a FK:
    // the stub row and its first blocks are inserted in one transaction, and
    // rome_agent_messages.id has no cascade contract to rely on.
    messageId: text("message_id").notNull(),
    // 0-based position within the trace. The (messageId, seq) primary key
    // makes replays of a failed append fail loudly instead of silently
    // double-counting accounting totals.
    seq: integer("seq").notNull(),
    // Denormalized so session-scoped deletes and reads don't need a join
    // through rome_agent_messages.
    sessionId: text("session_id").notNull(),
    content: text("content").notNull(), // JSON of a single trace block
    // A session_init block's system prompt, kept in rome_system_prompts by
    // this hash and left out of `content`. Reads put it back.
    systemPromptRef: text("system_prompt_ref"),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.seq] }),
    index("idx_rome_agent_trace_blocks_session_id").on(table.sessionId),
    // Whether a block still names a stored prompt, when blocks are deleted.
    index("idx_rome_agent_trace_blocks_system_prompt_ref")
      .on(table.systemPromptRef)
      .where(sql`${table.systemPromptRef} IS NOT NULL`),
    // Terminal result/error blocks are the canonical source for actual model
    // attribution. A trace message may contain terminal blocks from both the
    // owning Agent and its subagents, so this index must not enforce uniqueness.
    index("idx_rome_agent_trace_blocks_terminal_message")
      .on(table.messageId)
      .where(sql`json_extract(${table.content}, '$.type') IN ('result', 'error')`),
    index("idx_rome_agent_trace_blocks_turn_end_message")
      .on(table.messageId)
      .where(sql`json_extract(${table.content}, '$.type') = 'turn_end'`),
  ],
);

// Each system prompt a trace's session_init block carried, once per content.
// A turn's prompt is about 100 KB and most turns repeat one their chat already
// ran with, so a block names it by `system_prompt_ref` (this row's hash), and
// reads of the block put the prompt back. A prompt goes once no block names
// it, as when its chats are deleted. Not a FK, as with the blocks.
export const romeSystemPrompts = sqliteTable("rome_system_prompts", {
  // sha256 hex of `content`.
  hash: text("hash").primaryKey(),
  content: text("content").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// A chat's outputs: the files its agent wrote or showed, one row each time it
// did. Vocabulary: docs/domains/chats.md#outputs. Not a FK, as with the trace
// blocks above: rows are recorded with the trace, whose session row may not
// exist yet, and session-scoped deletes remove them explicitly.
export const chatOutputs = sqliteTable(
  "chat_outputs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id"),
    // The rome_agent_messages row that records it: the turn's trace, or the
    // reply that links a shown file.
    messageId: text("message_id"),
    // What recorded it, unique within the chat, so a backfill or a replay
    // records it once: the tool call's id, or `link:<message id>:<url>`.
    sourceKey: text("source_key").notNull(),
    kind: text("kind", { enum: ["written", "shown"] }).notNull(),
    // The path written, as the tool named it, or the shown copy's asset URL.
    path: text("path").notNull(),
    // The local file a shown copy was made from, when known.
    sourcePath: text("source_path"),
    // That file once its links were resolved, as core:show_file read it, so
    // a link in the projects folder to a memory file is known as memory's.
    // Null for a written file and for a copy recorded before it was kept.
    sourceRealPath: text("source_real_path"),
    name: text("name").notNull(),
    mimeType: text("mime_type"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_chat_outputs_source").on(table.sessionId, table.sourceKey),
    index("idx_chat_outputs_session_created").on(table.sessionId, table.createdAt),
  ],
);

// The chats whose outputs from before chat_outputs existed were read back once.
export const chatOutputBackfills = sqliteTable("chat_output_backfills", {
  sessionId: text("session_id").primaryKey(),
  backfilledAt: integer("backfilled_at", { mode: "timestamp_ms" }).notNull(),
});

// UI-state mirror only — the canonical feedback record ships via OTLP logs
// to rome-obs, since the user's SQLite never leaves their VM. The session_id
// FK + ON DELETE CASCADE guarantees feedback can't outlive its session even
// if a future delete path forgets to clear feedback rows manually.
export const webchatTurnFeedback = sqliteTable(
  "webchat_turn_feedback",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => romeSessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    rating: text("rating", { enum: TURN_FEEDBACK_RATINGS }).notNull(),
    comment: text("comment"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.turnId] }),
    index("idx_webchat_turn_feedback_session_id").on(table.sessionId),
  ],
);

export const routines = sqliteTable(
  "routines",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    // Optional caller-assigned identity. Unique when set (SQLite treats multiple
    // NULLs as distinct, so most routines can leave it null). Lets a caller make
    // create_routine idempotent/dedup-able without overloading `name` (the human
    // title): an app can key its managed routines and recreate them by key. A
    // duplicate key is rejected at create time.
    key: text("key").unique(),
    // The app that owns and manages this routine (its appId), e.g. "dream".
    // Null for routines a guardian or agent created directly. A managed routine is
    // the app's to maintain: users can't delete it (the dashboard/DELETE path and
    // agent's delete_routine both refuse), only the managing app can — so an app
    // can freely recreate its routines on sync without a user pruning them.
    // Uninstalling the app deletes its routines.
    managedBy: text("managed_by"),
    enabled: integer("enabled", { mode: "boolean" }).default(true),

    // Trigger config (JSON, discriminated by trigger.type)
    trigger: text("trigger", { mode: "json" }).notNull(),

    actionName: text("action_name").notNull(),
    // The account it runs on, as Rome shows it, when the action is a connected
    // service's tool. Null on one saved while Rome could not tell which.
    account: text("account"),
    args: text("args", { mode: "json" }).notNull(), // JSON array
    // Whether a run's record keeps the payload that fired it. Off for a routine
    // whose payloads are private and large, such as a whole mail: its runs then
    // keep only the payload's size.
    keepTriggerPayload: integer("keep_trigger_payload", { mode: "boolean" })
      .notNull()
      .default(true),
    // The person who created the routine, as a session actor (JSON): its fires
    // act for them, so a reminder's push reaches the person who asked. Null on
    // rows from before the column, whose fires act for the chat's owner.
    createdBy: text("created_by", { mode: "json" }),

    // The chat the routine works for: the chat its args send into, else the
    // chat it was made in. Null for a routine of no one chat, such as the
    // Concierge's follows and daily briefs. A chat's task list reads it.
    chatId: text("chat_id"),

    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastFiredAt: integer("last_fired_at", { mode: "timestamp" }),
    nextRunAt: integer("next_run_at", { mode: "timestamp" }),
  },
  (table) => [index("idx_routines_chat_id").on(table.chatId)],
);

export const routineRuns = sqliteTable(
  "routine_runs",
  {
    id: text("id").primaryKey(),
    routineId: text("routine_id")
      .references(() => routines.id)
      .notNull(),
    executionId: text("execution_id").notNull(),
    status: text("status", {
      enum: ["success", "error", "running", "pending_approval", "cancelled"],
    }).notNull(),
    payload: text("payload", { mode: "json" }),
    // The routine's trigger type when it fired, or `run_now` for a manual run.
    // Null on runs recorded before this column existed.
    firedBy: text("fired_by"),
    firedAt: integer("fired_at", { mode: "timestamp" }).notNull(),
    durationMs: integer("duration_ms"),
    error: text("error"),
  },
  (table) => [
    // Covers the latest-run read, which must not reach `payload` in the row.
    index("idx_routine_runs_latest").on(table.routineId, table.firedAt, table.id, table.status),
    index("idx_routine_runs_fired_at").on(table.firedAt),
    index("idx_routine_runs_status").on(table.status),
    index("idx_routine_runs_execution_id").on(table.executionId),
  ],
);

export const executionJournal = sqliteTable(
  "execution_journal",
  {
    id: text("id").primaryKey(),
    rootExecutionId: text("root_execution_id").notNull(),
    sequence: integer("sequence").notNull(),
    actionName: text("action_name").notNull(),
    argsHash: text("args_hash").notNull(),
    args: text("args", { mode: "json" }),
    result: text("result", { mode: "json" }),
    status: text("status").notNull(), // "completed" | "pending_approval" | "diverged"
    expectedActionName: text("expected_action_name"),
    expectedArgsHash: text("expected_args_hash"),
    actualActionName: text("actual_action_name"),
    actualArgsHash: text("actual_args_hash"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [
    index("idx_ej_root_execution_id").on(table.rootExecutionId),
    index("idx_ej_created_at").on(table.createdAt),
  ],
);

// One row per minted Connection. A connection kind may hold several. Its one
// grant lives in `connection_grants` below, keyed by custody (the connectionId).

export const connections = sqliteTable("connections", {
  id: text("id").primaryKey(),
  connectionKind: text("connection_kind").notNull(),
  label: text("label").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

// A service the person added by its address. `id` is its connection kind and
// its service id, and never changes. The row is written with the service's first
// connection and deleted with its last.
export const addedServices = sqliteTable("added_services", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
});

// What Rome keeps of one account of an added service. Accounts can have other
// tools, and one that moved to a new URL leaves the others at the old one.
export const addedServiceAccounts = sqliteTable("added_service_accounts", {
  connectionId: text("connection_id")
    .primaryKey()
    .references(() => connections.id, { onDelete: "cascade" }),
  // The full URL. It may hold a key, so it is kept as closely as a credential.
  address: text("address").notNull(),
  tools: text("tools", { mode: "json" }).notNull(), // ServiceTool[]
  toolsReadAt: integer("tools_read_at", { mode: "timestamp" }).notNull(),
});

// The events Rome asked a service for. A row belongs to whoever made its id, and
// outlives the connection: the same account connected again is followed again.
export const eventSubscriptions = sqliteTable("event_subscriptions", {
  id: text("id").primaryKey(),
  service: text("service").notNull(),
  account: text("account").notNull(),
  event: text("event").notNull(),
  args: text("args", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
});

// Where following a connection's events stands. Only its service's adapter reads
// `state`. It may hold a signing secret, so it is kept as closely as a credential.
export const connectionSyncStates = sqliteTable("connection_sync_states", {
  connectionId: text("connection_id")
    .primaryKey()
    .references(() => connections.id, { onDelete: "cascade" }),
  state: text("state", { mode: "json" }).notNull(),
});

// The spaces of Rome's own accounts where it does not listen, so a space with no
// row is listened to. A row belongs to the account and not to its connection: it
// outlives a disconnect, and Rome leaving the space. `name` is the space's name as
// the app last gave it, for when the app cannot.
export const unheardSpaces = sqliteTable(
  "unheard_spaces",
  {
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
    spaceId: text("space_id").notNull(),
    name: text("name"),
    since: integer("since", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.platform, table.accountId, table.spaceId] })],
);

// One row per channel a Connection backs: Rome's presence on a platform, with
// an id minted once and never changed. The first channel of a connection kind takes
// the connection kind's name as its id, and later ones get an opaque id. A linkable
// connection kind's account connected through setup always gets an opaque id, and only
// its account from before channels were recorded keeps the name. A row
// outlives its Connection, unbacked and unlinked, so its id is never minted
// again: a linkable connection kind's next Connection gets a channel of its own, and
// another connection kind's takes the row back. `agent` is no longer written
// or read: an account's agent lives on `connected_accounts`. `platform` is
// the platform the row was minted on, and the row keeps it.
export const channels = sqliteTable(
  "channels",
  {
    id: text("id").primaryKey(),
    connectionKind: text("connection_kind").notNull(),
    platform: text("platform").notNull(),
    connectionId: text("connection_id"),
    // The platform's own id for the account. With `platform` it is the
    // account's identity, so at most one record holds a pair. Vocabulary:
    // docs/domains/chats.md#account.
    platformAccountId: text("platform_account_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    agent: text("agent"),
  },
  (table) => [
    uniqueIndex("channels_connection_unique").on(table.connectionId),
    uniqueIndex("uq_channels_platform_account")
      .on(table.platform, table.platformAccountId)
      .where(sql`${table.platformAccountId} IS NOT NULL`),
  ],
);

// Chats' record of a connected account: one row per account a connection that
// lets Rome chat has reached, keyed by the account (the platform and the
// platform's own id) and holding the agent that speaks through it, null for
// none. The row outlives the connection, so disconnecting keeps the agent and
// connecting the same account again finds it. A connection whose grant has
// not reported its account yet has no row.
// Vocabulary: docs/domains/chats.md#connected-account.
export const connectedAccounts = sqliteTable(
  "connected_accounts",
  {
    platform: text("platform").notNull(),
    accountId: text("account_id").notNull(),
    agent: text("agent"),
  },
  (table) => [primaryKey({ columns: [table.platform, table.accountId] })],
);

// An agent link the move to account keys could not place yet, because its
// connection had not recorded the account it reaches. The boot pass that
// records grants' accounts places each one, and a connection that reports its
// account later takes its link then. A row goes once placed, or once its
// connection is gone.
export const connectedAccountsUnplaced = sqliteTable("connected_accounts_unplaced", {
  connectionId: text("connection_id").primaryKey(),
  agent: text("agent").notNull(),
});

// The grant ledger. Rows record outcomes only — never step/flow state
// or scheme-specific columns. `credential` is a PersistedCredential envelope
// stored as plain JSON (encryption was deliberately dropped); the envelope
// shape is kept so encryption can return later. A grant row is present in "unauthorized" from
// connection creation; giving a grant fills it. One grant = one credential row.
export const connectionGrants = sqliteTable(
  "connection_grants",
  {
    // The connection that holds the grant. A connection holds exactly one.
    // Vocabulary: docs/design/connections.md.
    custody: text("custody").primaryKey(),
    state: text("state").notNull(), // unauthorized | authorized | degraded | disconnecting
    credential: text("credential", { mode: "json" }), // PersistedCredential | null
    profile: text("profile", { mode: "json" }), // ProfileRecord | null — non-secret grant outcome
    grantedAt: integer("granted_at", { mode: "timestamp" }),
    grantEpoch: text("grant_epoch"),
    lastRenewedAt: integer("last_renewed_at", { mode: "timestamp" }),
    degradedAt: integer("degraded_at", { mode: "timestamp" }),
    degradedReason: text("degraded_reason"),
    // The account the grant reaches, read from its profile: the platform and
    // the platform's own id for the account. Null when the profile names none.
    platform: text("platform"),
    accountId: text("account_id"),
    // What the grant's capabilities keep for themselves while they run, such
    // as WhatsApp's session keys. Only they write it, and only while the
    // grant they were built on is the one held (`grant_epoch`); a new grant
    // starts without it. The grant's own writes leave it as it is.
    privateState: text("private_state", { mode: "json" }), // SecretRecord | null
  },
  (table) => [
    // At most one connection reaches an account at a time, across every kind of
    // connection on its platform. A broken (degraded) grant still counts, so a
    // broken connection keeps its account. Vocabulary:
    // docs/design/connections.md.
    uniqueIndex("uq_connection_grants_account")
      .on(table.platform, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL AND ${table.state} != 'unauthorized'`),
  ],
);

// Personal data: readings the guardian's devices push to Rome, such as Apple
// Health. Every row is personal data. Concept: docs/personal-data.md. All access
// goes through packages/core/src/personal-data/repository.ts.

// One stored reading. A sender's key names it, unique per source and origin,
// so a repeat of the same key replaces the reading instead of adding one.
export const personalDataPoints = sqliteTable(
  "personal_data_points",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    origin: text("origin").notNull(),
    type: text("type").notNull(),
    shape: text("shape").notNull(), // bucket | sample | record
    // hour | day for a bucket, null otherwise.
    resolution: text("resolution"),
    // Milliseconds since the epoch, UTC.
    startAt: integer("start_at").notNull(),
    endAt: integer("end_at").notNull(),
    // The IANA zone the device was in, so a day bucket keeps its local meaning.
    tz: text("tz").notNull(),
    // The sum for a cumulative type, the average for the rest.
    value: real("value"),
    unit: text("unit"),
    fields: text("fields", { mode: "json" }).$type<Record<string, number>>(),
    metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>(),
    dedupeKey: text("dedupe_key").notNull(),
    // A hash of the stored fields: an upsert with the same hash changes nothing.
    contentHash: text("content_hash").notNull(),
    // The ingest that last wrote the row.
    ingestId: integer("ingest_id").notNull(),
    // For a type the device sends as a snapshot of a window: the snapshot
    // that last sent the row. Its commit deletes the window's rows any other
    // snapshot sent. Null for a row sent any other way.
    snapshotId: text("snapshot_id"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_personal_data_points_key").on(table.source, table.origin, table.dedupeKey),
    index("idx_personal_data_points_query").on(
      table.source,
      table.type,
      table.resolution,
      table.startAt,
    ),
  ],
);

// The catalog: one row per source, origin and type, kept current by every
// ingest so reading the catalog never scans points.
export const personalDataTypes = sqliteTable(
  "personal_data_types",
  {
    source: text("source").notNull(),
    origin: text("origin").notNull(),
    type: text("type").notNull(),
    shape: text("shape").notNull(),
    unit: text("unit"),
    resolutions: text("resolutions", { mode: "json" }).$type<string[]>().notNull(),
    earliestAt: integer("earliest_at"),
    latestAt: integer("latest_at"),
    // What the device reports as complete, not the latest point: a day with no
    // steps still counts as synced.
    syncedThroughAt: integer("synced_through_at"),
    // The last committed snapshot, for a type the device sends as one: its
    // id, the window it holds whole, and when the device read it. Null until
    // the first commit, and for a type sent any other way.
    snapshotId: text("snapshot_id"),
    snapshotStartAt: integer("snapshot_start_at"),
    snapshotEndAt: integer("snapshot_end_at"),
    snapshotReadAt: integer("snapshot_read_at"),
    // The newest snapshot any batch has brought, committed or not, so a late
    // batch of an older one changes nothing.
    snapshotSeenId: text("snapshot_seen_id"),
    snapshotSeenReadAt: integer("snapshot_seen_read_at"),
    pointCount: integer("point_count").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.origin, table.type] })],
);

// One row per source and origin: the device that sends it and how its syncs go.
export const personalDataSources = sqliteTable(
  "personal_data_sources",
  {
    source: text("source").notNull(),
    origin: text("origin").notNull(),
    originName: text("origin_name"),
    platform: text("platform"),
    appVersion: text("app_version"),
    state: text("state").notNull(), // active | paused | off
    firstSyncAt: integer("first_sync_at"),
    lastSyncAt: integer("last_sync_at"),
    lastResult: text("last_result"), // ok | partial | error
    lastErrorCode: text("last_error_code"),
    // The source's short text for the Agent, written by core, never by the device.
    note: text("note"),
    // The device connection that reads the same data live, such as
    // `<deviceId>:apple_health`, as the device's sync names it. Null for a
    // source no connection reads, such as an import.
    connectionId: text("connection_id"),
  },
  (table) => [primaryKey({ columns: [table.source, table.origin] })],
);

// The server's ingest log, kept 90 days. It counts and ranges, and never holds
// a reading's value.
export const personalDataIngests = sqliteTable(
  "personal_data_ingests",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    origin: text("origin").notNull(),
    // Null for a row no batch wrote, such as a delete.
    batchId: text("batch_id"),
    trigger: text("trigger"),
    receivedAt: integer("received_at").notNull(),
    itemCount: integer("item_count").notNull().default(0),
    inserted: integer("inserted").notNull().default(0),
    updated: integer("updated").notNull().default(0),
    unchanged: integer("unchanged").notNull().default(0),
    deleted: integer("deleted").notNull().default(0),
    rejected: integer("rejected").notNull().default(0),
    rangeStartAt: integer("range_start_at"),
    rangeEndAt: integer("range_end_at"),
    durationMs: integer("duration_ms"),
    status: text("status").notNull(), // ok | partial | deleted
    errorCode: text("error_code"),
    // The answer the batch got, returned again for a repeat of the same batch.
    // It holds counts and rejected item codes, never a value.
    response: text("response", { mode: "json" }).$type<Record<string, unknown>>(),
  },
  (table) => [
    uniqueIndex("uq_personal_data_ingests_batch").on(table.source, table.origin, table.batchId),
    index("idx_personal_data_ingests_received").on(table.source, table.receivedAt),
  ],
);

export const conciergeTold = sqliteTable(
  "concierge_told",
  {
    id: text("id").primaryKey(),
    ownerKey: text("owner_key").notNull(),
    topicKey: text("topic_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    via: text("via", { enum: ["now", "brief"] }).notNull(),
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    toldAt: integer("told_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("uq_concierge_told_fact").on(table.ownerKey, table.topicKey, table.fingerprint),
    index("idx_concierge_told_recent").on(table.ownerKey, table.toldAt),
  ],
);

export const conciergeBriefRuns = sqliteTable(
  "concierge_brief_runs",
  {
    id: text("id").primaryKey(),
    runKey: text("run_key").notNull().unique(),
    ownerKey: text("owner_key").notNull(),
    slot: text("slot", { enum: ["morning", "evening", "now"] }).notNull(),
    localDate: text("local_date").notNull(),
    phase: text("phase", {
      enum: ["collecting", "draft", "published", "empty", "failed"],
    }).notNull(),
    leaseToken: text("lease_token").notNull(),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }).notNull(),
    draft: text("draft", { mode: "json" }).$type<
      | {
          id: string;
          fingerprint: string;
          /** Per-item text of a draft staged before a brief became one message. */
          text?: string;
          deadlineRisk?: {
            evidenceId: string;
            evidenceFingerprint: string;
            quote: string;
            deadlineAt: string;
          };
        }[]
      | null
    >(),
    chatId: text("chat_id"),
    messageId: text("message_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("idx_concierge_brief_runs_owner").on(table.ownerKey, table.createdAt),
    index("idx_concierge_brief_runs_pending").on(table.ownerKey, table.phase, table.createdAt),
  ],
);

/** Each published event, kept once (docs/design/events.md). It is also the
 * record that catches a repeat, kept eight days. A committed `seq` is never
 * given to another publish. */
export const events = sqliteTable(
  "events",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    topic: text("topic").notNull(),
    eventId: text("event_id").notNull(),
    publisher: text("publisher").notNull(),
    orderingKey: text("ordering_key"),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("events_repeat_idx").on(t.topic, t.eventId, t.seq),
    index("events_published_idx").on(t.publishedAt),
  ],
);

export const eventDeliveries = sqliteTable(
  "event_deliveries",
  {
    subscription: text("subscription").notNull(),
    seq: integer("seq")
      .notNull()
      .references(() => events.seq),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull(),
    lastError: text("last_error"),
  },
  (t) => [
    primaryKey({ columns: [t.subscription, t.seq] }),
    index("event_deliveries_due_idx").on(t.subscription, t.nextAttemptAt, t.seq),
    index("event_deliveries_seq_idx").on(t.seq),
  ],
);
