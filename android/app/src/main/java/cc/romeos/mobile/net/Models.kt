package cc.romeos.mobile.net

import java.io.File
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Wire types of the instance API the app reads, as ios/Rome/Networking/Models.swift
// reads them. Every field a server may leave out is optional, and unknown fields are
// ignored, so a newer server never breaks an older app.

val RomeJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
}

/** One Rome on the Rome Cloud account (`GET v1/instances`). */
@Serializable
data class CloudInstance(
    val id: String,
    val name: String,
    val slug: String = "",
    val origin: String,
    val status: String,
    /** `owner`, or `visitor` for a Rome shared with this account. */
    val role: String? = null,
) {
    val isRunning: Boolean get() = status == "running"
    /** Rome Cloud is setting it up: a new Rome, or one starting again. */
    val isSettingUp: Boolean get() = status == "provisioning" || status == "starting"
    /** Its setup failed; Rome Cloud's dashboard tries it again. */
    val setupFailed: Boolean get() = status == "failed"
    val isVisitor: Boolean get() = role == "visitor"
}

/** `GET /concierge/session`: the main Chat's id. */
@Serializable
data class ConciergeSessionInfo(val id: String, val unread: Int = 0)

/** A Concierge chat: the main Chat, or a topic chat. An untitled one has an empty name. */
@Serializable
data class ConciergeChat(
    val id: String,
    val name: String = "",
    val main: Boolean = false,
    val unread: Int? = null,
    val activityAt: String? = null,
    val pinnedAt: String? = null,
    val appId: String? = null,
    /** What the Concierge does in this chat now; absent when idle or on an older instance. */
    val activity: kotlinx.serialization.json.JsonObject? = null,
    /** Its owner's main chat with app [appId], which is never archived or deleted. */
    val appMain: Boolean = false,
    /** In the drawer's Older group, as the instance decides it. */
    val older: Boolean = false,
    /** A chat on a connection in the drawer's Channels group, as the instance decides it. It wins over [older]. */
    val channels: Boolean = false,
    /** Archived: listed only by `GET /concierge/chats?status=archived`. */
    val archived: Boolean = false,
    /**
     * Where a chat on a connection is: a Discord or Slack chat the Concierge answers, read here and
     * spoken in on its platform. Null for every other chat.
     */
    val connection: ChatConnection? = null,
)

/** Where a chat on a connection is, as `GET /concierge/chats` gives it. */
@Serializable
data class ChatConnection(
    /** The platform, such as `discord`. */
    val platform: String? = null,
    /** The platform's colored tile, light and dark. */
    val iconUrl: String? = null,
    val iconDarkUrl: String? = null,
    /** The platform's logo alone, in one color on nothing, which the drawer tints as a topic chat's `#`. */
    val markUrl: String? = null,
    /** The platform's name for the chat, such as a channel's name. */
    val place: String? = null,
    /** A DM, rather than a channel or a thread. */
    val direct: Boolean? = null,
    /** Whether the Concierge answers there now: false once its account is no longer connected. */
    val reachable: Boolean = true,
) {
    /** The platform as its people name it, such as "Discord"; empty when unknown. */
    val platformName: String
        get() = when (val id = platform.orEmpty()) {
            "" -> ""
            "whatsapp" -> "WhatsApp"
            "wechat" -> "WeChat"
            else -> id.replace('_', ' ').split(' ').joinToString(" ") { word -> word.replaceFirstChar { it.uppercaseChar() } }
        }
}

/**
 * `GET /concierge/chats/:id/follows-and-tasks`: what archiving or deleting a topic chat
 * would move to the main Chat or stop, and, while it is archived, the follows its archive
 * moved there.
 */
@Serializable
data class ConciergeChatWork(
    val follows: List<Follow> = emptyList(),
    val openTasks: List<OpenTask> = emptyList(),
    val movedFollows: List<Follow> = emptyList(),
) {
    @Serializable
    data class Follow(val source: String = "", val label: String = "", val target: String = "") {
        /** "Gmail · me@example.com", or the source alone when it has no target. */
        val name: String get() = if (target.isEmpty()) label else "$label · $target"
    }

    @Serializable
    data class OpenTask(val id: String = "", val title: String = "")

    val isEmpty: Boolean get() = follows.isEmpty() && openTasks.isEmpty()
}

/** `GET /concierge/chats`: the main chat first, then the topic chats in the drawer's order (pinned first). */
@Serializable
data class ConciergeChatsResponse(val chats: List<ConciergeChat> = emptyList())

/** One stored message. `content` is a JSON array of parts, or plain text on old rows. */
@Serializable
data class ChatMessage(
    val id: String,
    val sessionId: String,
    val turnId: String? = null,
    val role: String,
    val content: String,
    val createdAt: String,
    val traceSummary: TraceSummary? = null,
    val sender: MessageSender? = null,
    /** `failed` or `unknown`: the message was not (or may not have been) handed to the agent. */
    val inputState: String? = null,
    /** The emoji the Concierge reacted to a guardian message with. */
    val reaction: String? = null,
    /** Rome's status on a guardian message of its Chat: `working` or `failed`. It shows over the reaction. */
    val status: String? = null,
    /** The first message of the reply chain this one is in (docs/domains/chats.md#chat-thread). */
    val chatThreadId: String? = null,
) {
    val isUser: Boolean get() = role == "user"
    val isTrace: Boolean get() = role == "trace"

    /** Sent in by a routine, an app or an agent, not written by the guardian. */
    val isAutomated: Boolean get() = isUser && sender?.kind == "automated"

    /** Said by someone on the platform of a chat on a connection. */
    val saidOnPlatform: Boolean get() = isUser && sender?.kind == "participant"
}

@Serializable
data class MessageSender(
    val kind: String? = null,
    val sourceType: String? = null,
    val name: String? = null,
    /** For `participant`: their account on the chat's platform. */
    val accountId: String? = null,
)

@Serializable
data class TraceSummary(
    val totalSteps: Int? = null,
    val turnStatus: String? = null,
    val stoppedByUser: Boolean? = null,
    val terminalError: String? = null,
    /** What a failed turn's error was, as an error part says it (`code`, `provider`, `reason`). */
    val terminalErrorCode: String? = null,
    val terminalErrorProvider: String? = null,
    val terminalErrorReason: String? = null,
)

/** `GET /chat/sessions/:id/messages?limit=&before=`: oldest first. */
@Serializable
data class MessagePage(val messages: List<ChatMessage> = emptyList(), val nextCursor: String? = null)

/** `GET /chat/sessions/:id/messages/:messageId/thread`: a window of one reply chain, oldest first. */
@Serializable
data class ThreadPage(val messages: List<ChatMessage> = emptyList(), val hasOlder: Boolean = false, val hasNewer: Boolean = false)

/** `POST /chat/sessions/:id/turns`. */
@Serializable
data class CreatedTurn(
    val turnId: String? = null,
    val inputId: String? = null,
    val disposition: String? = null,
    val content: String? = null,
)

/** One in-flight turn of `GET /chat/sessions/:id/turns`. */
@Serializable
data class ActiveTurn(val turnId: String, val status: String? = null, val quiet: Boolean? = null)

/**
 * One row of `GET /chat/sessions`, or one chat (`GET /chat/sessions/:id`): what a task card reads
 * of its task chat, and what a chat reads of itself.
 */
@Serializable
data class ChatSession(
    val id: String,
    val name: String = "",
    val running: Boolean? = null,
    /** The chat waits on the guardian (a question or an approval) and no turn runs. */
    val awaitingGuardian: Boolean? = null,
    val kind: String? = null,
    val agentName: String? = null,
    val triggerKind: String? = null,
    val archivedAt: String? = null,
    /** The chat's read mark: an ISO time, or null when it was never read. */
    val lastSeenActivityAt: String? = null,
    /** Whether it follows the default provider; absent from an older server. */
    val followsDefault: Boolean? = null,
    /** The model it is pinned to while it does not follow the default. */
    val pinnedModel: PinnedModel? = null,
    /** The model its next turn runs; null in a list, from an older server, or when Rome cannot name it. */
    val nextModel: String? = null,
    /** Its name; absent from an older server. */
    val nextModelName: String? = null,
    /** The model it would run on Auto while its owner's pick runs; null on Auto, where [nextModel] is Auto's. */
    val autoModel: String? = null,
    val autoModelName: String? = null,
    /** The effort it stores and runs every turn at, as a task chat does its depth's; null when it stores none, or from an older server. */
    val savedReasoningEffort: String? = null,
) {
    /** Older servers omit the kind. Use the same fallback as the iOS drawer. */
    fun chatKind(mainId: String?): String = kind ?: when {
        triggerKind == "concierge" -> "task"
        id == mainId || id == "concierge" -> "main"
        agentName == "core:concierge" -> "topic"
        else -> "other"
    }

    /**
     * What a chat that does not follow the default is pinned to, and who pinned it
     * (docs/domains/agents.md#pinned-chat): `owner` (a pick in the model menu) or `kept`.
     */
    @Serializable
    data class PinnedModel(
        val by: String = "kept",
        val providerId: String = "unknown",
        val selection: String? = null,
        val model: String? = null,
        /** The model's name; absent from an older server. */
        val modelName: String? = null,
    )
}

/** `GET /devices`: the guardian's devices. */
@Serializable
data class ChatDevices(val devices: List<ChatDevice> = emptyList())

@Serializable
data class ChatDevice(
    val id: String,
    val name: String,
    /** `ios`, `android`, `macos`, `windows` or `linux`. */
    val platform: String? = null,
    /** `connected`, `not_connected` or `unknown`. */
    val status: String = "unknown",
    val lastSeenAt: String? = null,
) {
    val connected get() = status == "connected"
}

/** `GET /models`: what a chat's model menu offers, in the order to show it. */
@Serializable
data class ModelOptions(val models: List<Option> = emptyList()) {
    @Serializable
    data class Option(
        /** The model's provider and its own id: `openai/gpt-6.3-astra`. */
        val id: String,
        val name: String,
        /** Shown before "More models". */
        val common: Boolean = false,
        /** False when no signed-in account runs it. */
        val available: Boolean = true,
    ) {
        val provider: String get() = id.substringBefore('/')

        /** The id a chat records for the model it runs. */
        val model: String get() = id.substringAfter('/')
    }

    companion object {
        /** What a chat's model is set to for it to follow the default. */
        const val AUTO = "auto"
    }
}

/** One routine of `GET /routines`, with only what a routine card reads. A routine is on unless `enabled` is `false`. */
@Serializable
data class RoutineRef(
    val id: String,
    val name: String? = null,
    val key: String? = null,
    val enabled: Boolean? = null,
)

/** `GET /approvals/:id`: the decision and the state of its execution. */
@Serializable
data class ApprovalRecord(
    val id: String,
    val status: String,
    val executionState: String? = null,
    val executionError: String? = null,
    val resolvedBy: String? = null,
)

/** `GET /voice-input`. */
@Serializable
data class VoiceInputInfo(
    val available: Boolean,
    /** Where speech becomes text; null while Rome cannot name it, or from an older instance. */
    val place: Place? = null,
    /** Why it cannot name one: Rome Cloud cannot serve voice input right now. */
    val placeUnknown: String? = null,
) {
    /** The speech provider, such as "Soniox", and the host Rome sends the audio to. */
    @Serializable
    data class Place(val provider: String = "", val host: String = "")
}

/** `GET /voice-conversation`: true only for the guardian, where Rome Cloud lets their account use it. */
@Serializable
data class VoiceConversationInfo(val available: Boolean = false)

/** A file the guardian sends with a message. */
class OutgoingFile(val name: String, val mimeType: String, val content: File) {
    val size = content.length()

    companion object {
        /** MAX_MESSAGE_UPLOAD_BYTES in packages/api-types/src/uploads.ts. */
        const val MESSAGE_LIMIT = 90L * 1024 * 1024
    }
}

// The Agent page: a chat's task list (`GET /chats/:chatId/tasks`) and outputs
// (`GET /chat/sessions/:id/outputs`). Each row is read on its own, so one the app
// cannot read drops alone, never the list.

/** A task as its row shows it. Times are epoch milliseconds (an ISO string reads too: see [millisOf]). */
@Serializable
data class TaskDto(
    val id: String,
    val title: String = "",
    /** `needs_you`, `active`, `later` or `ended`. */
    val status: String = "",
    /** Why an ended task ended: `done`, `failed`, `stopped`, `no_response`. */
    val endReason: String? = null,
    val openWait: kotlinx.serialization.json.JsonObject? = null,
    val waitingSince: kotlinx.serialization.json.JsonPrimitive? = null,
    val laterAt: kotlinx.serialization.json.JsonPrimitive? = null,
    val chat: TaskChatRef? = null,
    val createdAt: kotlinx.serialization.json.JsonPrimitive? = null,
    val updatedAt: kotlinx.serialization.json.JsonPrimitive? = null,
    val completedAt: kotlinx.serialization.json.JsonPrimitive? = null,
)

/** A time as the server writes it, epoch milliseconds or ISO 8601, as epoch milliseconds; null for none. */
fun millisOf(value: kotlinx.serialization.json.JsonElement?): Long? {
    val p = value as? kotlinx.serialization.json.JsonPrimitive ?: return null
    if (p is kotlinx.serialization.json.JsonNull) return null
    if (!p.isString) return p.content.toDoubleOrNull()?.toLong()
    return runCatching { java.time.Instant.parse(p.content).toEpochMilli() }.getOrNull()
}

/**
 * An ISO 8601 time, with `Z` or an offset; null for none. Claude's reset times end in `+00:00`,
 * which `Instant.parse` refuses before Android 14.
 */
fun instantOf(text: String?): java.time.Instant? =
    text?.let { runCatching { java.time.OffsetDateTime.parse(it).toInstant() }.getOrNull() }

@Serializable
data class TaskChatRef(val id: String, val name: String = "")

/** One task chat as a task link draws it: its current name and its status (`GET /chats/:chatId/task-links`). */
@Serializable
data class TaskLinkInfo(
    val id: String,
    val name: String = "",
    /** `needs_you`, `active`, `later` or `ended`; one this build does not know reads as active. */
    val status: String = "active",
    /** Why an ended task ended: `done`, `failed`, `stopped`, `no_response`. */
    val endReason: String? = null,
)

/** A task's repeat: `HH:mm` on some days (null: every day). */
@Serializable
data class TaskSchedule(val at: String, val days: List<String>? = null)

/** A pending check: when it runs (epoch ms), and whether it repeats. */
@Serializable
data class TaskCheckRef(val id: String, val at: Long? = null, val recurring: Boolean = false)

@Serializable
data class PendingCheck(
    val id: String,
    val name: String = "",
    val at: Long? = null,
    val waitingFor: String? = null,
    val createdAt: kotlinx.serialization.json.JsonPrimitive? = null,
)

@Serializable
data class RoutineTrigger(val type: String = "other", val localTime: String? = null, val rrule: String? = null, val date: String? = null, val eventName: String? = null)

@Serializable
data class RoutineRun(val status: String = "")

@Serializable
data class RoutineFrom(val id: String = "", val title: String = "")

/** One row of a task list group, by its `kind`. */
sealed interface TaskRow {
    /** When it was made, in epoch milliseconds, for its menu's header. */
    val createdAt: Long?

    data class Task(val task: TaskDto, val schedule: TaskSchedule?, val check: TaskCheckRef?) : TaskRow {
        override val createdAt get() = millisOf(task.createdAt)
    }
    data class Check(val check: PendingCheck) : TaskRow {
        override val createdAt get() = millisOf(check.createdAt)
    }
    data class Follow(
        val source: String,
        val label: String,
        val target: String,
        val state: String,
        val digestTimes: List<String>,
        val nextAt: Long?,
        override val createdAt: Long?,
    ) : TaskRow
    data class Routine(
        val id: String,
        val name: String,
        val trigger: RoutineTrigger,
        val enabled: Boolean,
        val nextRunAt: Long?,
        val lastRun: RoutineRun?,
        val fromTask: RoutineFrom?,
        override val createdAt: Long?,
    ) : TaskRow
}

/** A group of the task list: `needs_you`, `active`, `later`, `scheduled` or `ended` (paged, with its `total`). */
data class TaskGroup(val key: String, val items: List<TaskRow>, val total: Int?, val nextCursor: String?)

/** One file the chat's agent wrote or showed (`ChatOutputDto`). */
@Serializable
data class ChatOutput(
    val id: String,
    /** `written` or `shown`. */
    val kind: String = "written",
    val name: String = "",
    val mimeType: String? = null,
    val fileKind: String? = null,
    val at: String = "",
    val missing: Boolean = false,
    /** The task chat that made it, for a Concierge chat's list. */
    val from: OutputFrom? = null,
    /** `/api/...` route of the file's bytes; null when it cannot be read. */
    val contentUrl: String? = null,
    val thumbnailUrl: String? = null,
    /**
     * Its file may get a share link: it can be served, is not in memory, and a shown copy names
     * the file it copied. Null from a server that shares no files.
     */
    val shareable: Boolean? = null,
    /** Its file's live share link; null while it has none, and from a server that shares no files. */
    val share: OutputShare? = null,
)

/** The live share link of an output's file. docs/domains/chats.md#share-link */
@Serializable
data class OutputShare(
    /** The link's id, which `DELETE /chat/shares/:id` revokes. */
    val id: String,
    /** `/share/<token>`, on the instance. */
    val url: String,
    /** The file differs from the copy the link opens, so updating the link would show something new. */
    val stale: Boolean = false,
)

/**
 * The answer of `POST /chat/sessions/:id/outputs/:outputId/share`, or the link a 409 carries:
 * the file's link, new or given a fresh copy. Only the fields the app reads; the wire type is
 * `packages/api-types/src/shares.ts`.
 */
@Serializable
data class OutputShareResult(val id: String, val url: String)

@Serializable
data class OutputFrom(val chatId: String, val name: String = "")

@Serializable
data class ChatOutputsResponse(val outputs: List<ChatOutput> = emptyList(), val indexing: Boolean = false)

/**
 * A topic chat's working folder (`WorkingFolder` in the API types): a project in the
 * instance's projects folder, or a folder on a computer. The Concierge starts the chat's
 * tasks in one of them.
 */
@Serializable
data class WorkingFolder(
    /** `project` or `device`. */
    val kind: String,
    /** A project's name in the projects folder, or a real path on the device. */
    val path: String,
    val deviceId: String? = null,
    val deviceName: String? = null,
) {
    val isDevice: Boolean get() = kind == DEVICE

    /** The same folder whatever the server named its device. */
    val id: String get() = if (isDevice) "d:${deviceId.orEmpty()}:$path" else "p:$path"

    /** The folder's own name: the path's last part. */
    val name: String get() = path.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: path

    /** As a client sends it (`WorkingFolderInput`): a project path, or a device and a path. */
    val input: kotlinx.serialization.json.JsonObject
        get() = kotlinx.serialization.json.buildJsonObject {
            put("kind", kotlinx.serialization.json.JsonPrimitive(kind))
            if (isDevice) put("deviceId", kotlinx.serialization.json.JsonPrimitive(deviceId.orEmpty()))
            put("path", kotlinx.serialization.json.JsonPrimitive(path))
        }

    companion object {
        const val PROJECT = "project"
        const val DEVICE = "device"

        fun project(name: String) = WorkingFolder(PROJECT, name)

        fun device(id: String, name: String, path: String) = WorkingFolder(DEVICE, path, deviceId = id, deviceName = name)
    }
}

/** The list with `folder` added once, at the end. */
fun List<WorkingFolder>.adding(folder: WorkingFolder): List<WorkingFolder> = if (any { it.id == folder.id }) this else this + folder

/**
 * `GET /chat/locations`: the places a working folder can be picked from. `devices` is null
 * when Rome could not read the device list in time; it already leaves out devices with no
 * folders, such as phones.
 */
@Serializable
data class ChatLocations(val projects: Catalog = Catalog(), val devices: List<Device>? = null) {
    @Serializable
    data class Project(val name: String, val displayName: String? = null) {
        val label: String get() = displayName ?: name
    }

    @Serializable
    data class Catalog(val projects: List<Project> = emptyList())

    @Serializable
    data class Device(val id: String, val name: String, val platform: String? = null)

    /** The projects a folder can be picked from: the default project, where every chat runs when none is picked, is no folder to add. */
    val pickableProjects: List<Project> get() = projects.projects.filter { it.name != DEFAULT_PROJECT }

    /** Whether there is anything to pick at all. */
    val hasPlaces: Boolean get() = pickableProjects.isNotEmpty() || !devices.isNullOrEmpty()

    companion object {
        const val DEFAULT_PROJECT = "default"
    }
}

/** `GET /devices/:deviceId/files`: one folder on a computer. */
@Serializable
data class DeviceFolderListing(
    /** Real path, symlinks resolved. */
    val path: String,
    /** Null at the filesystem root. */
    val parent: String? = null,
    val entries: List<Entry> = emptyList(),
) {
    @Serializable
    data class Entry(
        val name: String,
        val type: String = "",
        /** Sent when the request asked for hidden entries; an older instance sends none and keeps them, so a dot name counts as hidden then. */
        val hidden: Boolean? = null,
    ) {
        val isHidden: Boolean get() = hidden ?: name.startsWith(".")
    }

    /**
     * The folders a search shows, in name order: with no search, the ones not hidden; with
     * one, every folder whose name matches, hidden or not.
     */
    fun folders(matching: String = ""): List<String> {
        val query = matching.trim()
        return entries
            .filter { it.type == "dir" && if (query.isEmpty()) !it.isHidden else it.name.contains(query, ignoreCase = true) }
            .map { it.name }
            .sortedWith(String.CASE_INSENSITIVE_ORDER)
    }
}

/** One app on the instance, as `GET /api/apps` lists it. Every field but the id is optional, so an older server keeps decoding. */
@Serializable
data class InstalledApp(
    val id: String,
    val displayName: String? = null,
    /** `/api/apps/<id>/icon` when the app has one. */
    val iconUrl: String? = null,
    /** The installed version: a new one may bring a new icon, and an upgrade is offered against it. */
    val version: String? = null,
    /** `/full/apps/<id>`, set only when the app is running and has a page. */
    val fullHref: String? = null,
    /** `local` (made here), `appstore` (installed) or `builtin` (ships with Rome). */
    val origin: String? = null,
    val hideInLauncher: Boolean? = null,
    /** The app shows on the launcher. An older server leaves it out, and the app works it out from `hideInLauncher`. */
    val isInLauncher: Boolean? = null,
    // The rest is what the app's menu reads (`AppAction.menu`), as the web's app menu does. An
    // older server may leave any of it out: the entry it gates stays hidden.
    /** `installed`, `installing`, `failed` and the like. */
    val phase: String? = null,
    val isEnabled: Boolean? = null,
    val canToggle: Boolean? = null,
    val canUninstall: Boolean? = null,
    val canPublish: Boolean? = null,
    val canManagePublicAccess: Boolean? = null,
    /** The app ships its source, so it can be remixed. */
    val includeSource: Boolean? = null,
    val hasFrontend: Boolean? = null,
    /** `/apps/<id>`, the app's page inside the dashboard. */
    val href: String? = null,
    /** Whether the menu offers Remix and Pin. An older server leaves them out, and the app works them out itself (`AppAction`). */
    val canRemix: Boolean? = null,
    val canPin: Boolean? = null,
) {
    val name: String get() = displayName ?: id

    /** The server's `isInLauncher`, or an older server's rule: off for `user-skills` and for an app that sets `hideInLauncher`. */
    val inLauncher: Boolean get() = isInLauncher ?: (hideInLauncher != true && id != "user-skills")
}

@Serializable
data class AppList(val apps: List<InstalledApp> = emptyList())

/** One app of `GET /apps/updates`: a newer release it can be upgraded to. */
@Serializable
data class AppUpgrade(
    val appId: String,
    /** The installed version this was worked out against: once the app's version differs, it is stale and never offered. */
    val currentVersion: String,
    val availableVersion: String,
    /** What `POST /apps` takes back to upgrade, as the server wrote it. */
    val targetSource: kotlinx.serialization.json.JsonElement,
)

@Serializable
data class AppUpgrades(val upgradable: List<AppUpgrade> = emptyList())

/** `GET /sidebar`: the dashboard sidebar's pins, in order: apps, and the dashboard's own pages (`builtin`). */
@Serializable
data class SidebarPins(val pins: List<SidebarPin> = emptyList())

@Serializable
data class SidebarPin(val type: String, val id: String)

/**
 * Who is signed in, as `GET /auth/me` names them, read as iOS and the web's profile menu read
 * it: the guardian's display name (null when none is set, which shows as "Guardian"), or a
 * visitor's email.
 */
data class AccountIdentity(val guardian: Boolean, val name: String?, val avatarUrl: String? = null)

/**
 * `GET` and `PATCH /concierge/chats/:chatId/settings`: a Concierge chat's settings, the main
 * chat's or a topic chat's. The main chat's name is always "Main chat".
 */
@Serializable
data class ChatSettings(
    val name: String = "",
    val workingFolders: List<WorkingFolder> = emptyList(),
    /** The chat keeps its name, a chat on a connection's, which is its platform's. */
    val fixedName: Boolean? = null,
)

/** What a settings save sends: a null field stays as it is. */
data class ChatSettingsUpdate(
    /** A topic chat's new name; the main chat keeps its own. */
    val name: String? = null,
    val workingFolders: List<WorkingFolder>? = null,
    /** The folders as last read: the server answers 409 when they changed. */
    val expectedWorkingFolders: List<WorkingFolder>? = null,
) {
    val isEmpty: Boolean get() = this == ChatSettingsUpdate()

    val body: JsonObject
        get() = JsonObject(
            buildMap {
                name?.let { put("name", JsonPrimitive(it)) }
                workingFolders?.let { put("workingFolders", JsonArray(it.map(WorkingFolder::input))) }
                expectedWorkingFolders?.let { put("expectedWorkingFolders", JsonArray(it.map(WorkingFolder::input))) }
            },
        )
}

/**
 * `GET /ai-tools/status`: the AI accounts chats run on (Claude, ChatGPT), each with its login,
 * usage and quota, a ChatGPT device-code login in progress, and the default model
 * (docs/domains/agents.md#default-provider), as iOS's `AIToolsStatus` reads it.
 */
@Serializable
data class AiToolsStatus(
    val claude: Provider? = null,
    val codex: Provider? = null,
    val codexDeviceLogin: DeviceLogin? = null,
    val defaultProvider: DefaultState? = null,
) {
    @Serializable
    data class Window(val usedPercent: Double? = null, val resetsAt: String? = null)

    @Serializable
    data class Usage(
        val fiveHour: Window? = null,
        val sevenDay: Window? = null,
        /** The last read of the usage failed: its windows may be old. */
        val error: String? = null,
    )

    @Serializable
    data class Provider(
        val loggedIn: Boolean? = null,
        val usage: Usage? = null,
        val quotaExhausted: Boolean? = null,
        /** The login expired or was revoked: logging in again fixes it. */
        val needsReauth: Boolean? = null,
        /** When the usage limit ends, while [quotaExhausted]. */
        val quotaExhaustedUntil: String? = null,
        /** How Claude is let in: `stored-compatible` and `environment` are API keys, with no usage or logout here. */
        val authMethod: String? = null,
        /** How ChatGPT is let in: `chatgpt`, or `apikey`, which has no usage windows. */
        val authMode: String? = null,
    ) {
        val usesApiKey: Boolean get() = authMethod == "stored-compatible" || authMethod == "environment"

        /** The login is a subscription, whose windows [usage] tells. */
        val hasWindows: Boolean get() = !usesApiKey && authMode != "apikey"
    }

    /** A ChatGPT device-code login in progress. */
    @Serializable
    data class DeviceLogin(
        val running: Boolean? = null,
        val userCode: String? = null,
        val verificationUrl: String? = null,
        /** Why the last login did not complete: expired or declined. */
        val lastError: String? = null,
    )

    /** The provider chats that follow the default run on; absent from a server before the default existed. */
    @Serializable
    data class DefaultState(
        /** `anthropic`, `openai` or `rome_credits`; null while none is set. */
        val provider: String? = null,
        val signedIn: SignedIn? = null,
        /** Whether Rome credits could run chats once no AI account is logged in. */
        val romeCreditsUsable: Boolean? = null,
        /** How many chats follow the default, so a change of it would move them. */
        val followingChats: Int? = null,
    ) {
        @Serializable
        data class SignedIn(
            val anthropic: Boolean? = null,
            val openai: Boolean? = null,
            @SerialName("rome_credits") val romeCredits: Boolean? = null,
        )
    }

    fun provider(account: AiAccount): Provider? = if (account == AiAccount.ChatGpt) codex else claude
}

/** The two AI accounts the guardian logs in to, by the default provider each one is. */
enum class AiAccount(val wire: String, val route: String, val brand: String) {
    ChatGpt("openai", "codex", "ChatGPT"),
    Claude("anthropic", "claude", "Claude"),
    ;

    val other: AiAccount get() = if (this == ChatGpt) Claude else ChatGpt

    companion object {
        fun of(wire: String?): AiAccount? = entries.firstOrNull { it.wire == wire }
    }
}

/** The default provider's wire name for Rome credits. */
const val ROME_CREDITS = "rome_credits"

/** `POST /ai-tools/codex/device-login/start`: the code to enter, and where. */
@Serializable
data class DeviceLoginCode(val userCode: String? = null, val verificationUrl: String? = null)

/** `GET /ai-tools/rome-credits`: the account's Rome credits, in microdollars as decimal strings; null with none. */
@Serializable
data class RomeCreditsResponse(val credits: Credits? = null) {
    @Serializable
    data class Credits(
        val availableMicros: String? = null,
        val balanceMicros: String? = null,
        val grantedMicros: String? = null,
        val enabled: Boolean? = null,
    ) {
        /** What is left, in dollars; null when the server does not say. */
        val availableDollars: Double? get() = (availableMicros ?: balanceMicros)?.toDoubleOrNull()?.div(1_000_000)
    }
}

/** `GET /dashboard-access`: the team's emails, and which of them have signed in at least once. */
@Serializable
data class TeamMembers(val cloudEmailAccess: List<String> = emptyList(), val joined: List<String>? = null)

/**
 * A share link (`GET /chat/shares`) to some turns of a chat or to one file of its outputs: what
 * it opens, its title (a file link's is the file's name), and the chat it was made from as named now.
 */
@Serializable
data class ChatShareLink(
    val id: String,
    val url: String,
    val title: String? = null,
    val createdAt: String? = null,
    val chatId: String? = null,
    /** The chat's name now; the main Chat's is "Chat". */
    val chatName: String? = null,
    /** `chat` or `file`; null from a server that shares chats only. */
    val kind: String? = null,
) {
    /** It opens one file, not turns of a chat. */
    val isFile: Boolean get() = kind == "file"

    /** A kind this build knows, which it lists; a link of another is left out. */
    val known: Boolean get() = kind == null || kind == "chat" || kind == "file"
}

/** A file the picked turns link to (`POST /chat/sessions/:id/share/files`), as `packages/api-types/src/shares.ts` has it. */
@Serializable
data class ChatShareFile(
    /** Names the file when the link is made. */
    val id: String,
    val name: String,
    /** The path the messages link it by, which tells files of one name apart. */
    val link: String? = null,
    val fileKind: String? = null,
    /** In bytes; null for a file that cannot go with a link. */
    val size: Long? = null,
    /** Why it cannot go with a link; null when it can. */
    val reason: String? = null,
)

@Serializable
data class ChatShareFiles(val files: List<ChatShareFile> = emptyList())

/**
 * One hit of `GET /chat/sessions/search`: a chat and its newest message that holds every word
 * of the search. The server answers one hit per chat, newest first.
 */
@Serializable
data class SearchHit(val session: ChatSession, val message: Snippet) {
    @Serializable
    data class Snippet(val id: String, val role: String = "", val snippet: String = "", val createdAt: String? = null)
}
