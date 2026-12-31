package cc.romeos.mobile.net

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

// `GET /api/connections` as Settings › Connections reads it: one entry per kind, with its
// accounts inside, and every rule already answered by the instance
// (`packages/api-types/src/connection-kinds.ts`), as ios/Rome/Networking/ConnectionKinds.swift
// reads it. The app draws what it reads and works out no state, name or offer of its own.

private fun JsonElement?.obj(): JsonObject? = this as? JsonObject

private fun JsonElement?.str(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonElement?.arr(): List<JsonElement> = (this as? JsonArray).orEmpty()

private fun JsonElement?.webPage(): String? = str()?.takeIf { it.startsWith("https://") || it.startsWith("http://") }

/** One kind of connection, drawn as one row: "Telegram", "Gmail". */
data class ConnectionKind(
    /** The kind's id, such as `telegram` or `composio:gmail`. */
    val kind: String,
    val name: String,
    /** Its mark for a light page, and for a dark one when it has its own. */
    val iconUrl: String? = null,
    val iconDarkUrl: String? = null,
    /** Who holds the access: Rome, or the guardian's Composio account. */
    val composio: Boolean = false,
    /** The account that most needs the guardian; null with no account. */
    val status: ConnectionStatus? = null,
    /** How to connect a new account; null when none can be added. */
    val connect: ConnectAction? = null,
    /** Other kinds that reach the same accounts, such as GitHub's whole account next to Rome's GitHub App. */
    val otherWays: List<ConnectionKind> = emptyList(),
    val accounts: List<ConnectionAccount> = emptyList(),
    /** What a connection of the kind lets the agent do, in the language the request named; null from an instance that predates it. */
    val about: ConnectionAbout? = null,
    /**
     * Whether accounts of the kind are connected and managed on the web, as the instance says when
     * a phone cannot finish connecting one (`finishesOn`, `web` or `computer` alike): the app then
     * neither connects, reconnects nor disconnects one. False from an instance that predates it.
     */
    val managedOnTheWeb: Boolean = false,
    /** Whether connecting or reconnecting one also needs a device apart from this phone (`finishesOn: "computer"`), as WhatsApp's QR code does. */
    val needsAComputer: Boolean = false,
) {
    /** The row leads somewhere: the kind needs the guardian, has an account, or has a setup to start. */
    val addable: Boolean
        get() = (status != null && status != ConnectionStatus.Working) || accounts.isNotEmpty() || connect is ConnectAction.Start

    companion object {
        fun of(json: JsonElement?): ConnectionKind? {
            val o = json.obj() ?: return null
            val kind = o["kind"].str() ?: return null
            val name = o["name"].str() ?: return null
            val icon = o["icon"].obj()
            val finishesOn = o["finishesOn"].str()
            return ConnectionKind(
                kind = kind,
                name = name,
                iconUrl = icon?.get("url").str(),
                iconDarkUrl = icon?.get("darkUrl").str(),
                composio = o["origin"].str() == "composio",
                status = ConnectionStatus.of(o["status"]),
                connect = ConnectAction.of(o["connect"]),
                otherWays = o["otherWays"].arr().mapNotNull(::of),
                accounts = o["accounts"].arr().mapNotNull(ConnectionAccount::of),
                about = ConnectionAbout.of(o["about"]),
                managedOnTheWeb = finishesOn == "web" || finishesOn == "computer",
                needsAComputer = finishesOn == "computer",
            )
        }

        /** `GET /api/connections`'s `kinds`; null when the answer has none. */
        fun list(body: JsonElement?): List<ConnectionKind>? = (body.obj()?.get("kinds") as? JsonArray)?.mapNotNull(::of)
    }
}

/** One account a kind reaches: a Telegram bot, a Gmail address. */
data class ConnectionAccount(
    /** The connection's id, which Disconnect names. */
    val id: String,
    val name: String? = null,
    val handle: String? = null,
    val status: ConnectionStatus = ConnectionStatus.Working,
    /** What fixes a broken account; null otherwise. */
    val reconnect: ConnectAction? = null,
    /** The instance is still asking the platform how the account stands, so its status may change within seconds. */
    val checking: Boolean = false,
    /** What the account lets the agent do, for a kind whose lines name the account ("Reply when people message @rome_bot"). */
    val about: ConnectionAbout? = null,
    /** The communities the account is in, by name, such as the Discord servers Rome's bot was added to. */
    val communities: List<String> = emptyList(),
    /** What Rome reaches of the account, for a kind whose guardian limits it; null for every other. */
    val reach: AccountReach? = null,
) {
    /** How a person tells it apart: the communities it is in, as Rome's Discord bot has the same name on every Rome, else its handle, else its name. */
    val label: String? get() = communities.joinToString(", ").ifEmpty { handle ?: name }

    /** The step left once GitHub's sign-in is done: picking the repositories Rome's GitHub App may reach. Null once some are picked. */
    val pendingInstall: ConnectionStatus.NeededSetting?
        get() = (status as? ConnectionStatus.NeedsSetup)?.settings?.firstOrNull { it.id == "github-app.install" }

    companion object {
        fun of(json: JsonElement?): ConnectionAccount? {
            val o = json.obj() ?: return null
            return ConnectionAccount(
                id = o["id"].str() ?: return null,
                name = o["name"].str(),
                handle = o["handle"].str(),
                status = ConnectionStatus.of(o["status"]) ?: return null,
                reconnect = ConnectAction.of(o["reconnect"]),
                checking = (o["checking"] as? JsonPrimitive)?.booleanOrNull == true,
                about = ConnectionAbout.of(o["about"]),
                communities = o["communities"].arr().mapNotNull { community -> community.obj()?.get("name").str()?.takeIf { it.isNotEmpty() } },
                reach = AccountReach.of(o["reach"]),
            )
        }
    }
}

/** The part of an account Rome reaches: GitHub's repositories, Notion's pages. */
data class AccountReach(
    val of: Of,
    /** One for each owner, such as a GitHub organization; empty while the service has not said. */
    val parts: List<Part> = emptyList(),
    val change: Change? = null,
) {
    enum class Of(val wire: String) { Repositories("repositories"), Pages("pages") }

    /** What one owner lets Rome reach. */
    data class Part(
        /** Named only when there are several. */
        val owner: String? = null,
        val all: Boolean = false,
        /** The first few names, "" for an untitled page; null when the service named none. */
        val names: List<String>? = null,
        /** How many more; null when there are more but not counted. */
        val more: Int? = null,
    )

    /** Where it is changed. */
    sealed interface Change {
        /** The service's own page. */
        data class Page(val url: String) : Change

        /** Signing in again, by this setup. */
        data class SignIn(val action: ConnectAction.Start) : Change
    }

    companion object {
        /** Null for a reach this app does not know. */
        fun of(json: JsonElement?): AccountReach? {
            val o = json.obj() ?: return null
            val of = Of.entries.firstOrNull { it.wire == o["of"].str() } ?: return null
            val change = o["change"].obj()
            return AccountReach(
                of = of,
                parts = o["parts"].arr().mapNotNull { it.obj() }.map { part ->
                    val chosen = part["chosen"]
                    Part(
                        owner = part["owner"].str(),
                        all = chosen.str() == "all",
                        names = (chosen.obj()?.get("names") as? JsonArray)?.mapNotNull { it.str() },
                        more = (chosen.obj()?.get("more") as? JsonPrimitive)?.intOrNull,
                    )
                },
                change = change?.get("url").webPage()?.let(Change::Page) ?: change?.get("start").str()?.let { Change.SignIn(ConnectAction.Start(it)) },
            )
        }
    }
}

/**
 * What a kind lets the agent do, as the instance writes it in the app's language: a few lines,
 * and a note on how the access is given and taken back where the kind has one.
 */
data class ConnectionAbout(val lines: List<String>, val note: String? = null) {
    companion object {
        /** Null without a line. */
        fun of(json: JsonElement?): ConnectionAbout? {
            val o = json.obj() ?: return null
            val lines = o["lines"].arr().mapNotNull { it.str() }
            if (lines.isEmpty()) return null
            return ConnectionAbout(lines, o["note"].str())
        }
    }
}

/** How a connection stands, and so the one step that fixes it: none, a setting changed on the platform, or a reconnect. */
sealed interface ConnectionStatus {
    data object Working : ConnectionStatus

    data class NeedsSetup(val settings: List<NeededSetting>) : ConnectionStatus

    /** Only reconnecting fixes it. */
    data class Broken(val reason: BrokenReason = BrokenReason.Other) : ConnectionStatus

    /** A state a newer instance answers that this app does not know: it needs the guardian, and the web says what to do. */
    data object Unknown : ConnectionStatus

    enum class BrokenReason(val wire: String?) {
        /** The platform stopped accepting the access. */
        AccessRefused("access-refused"),
        /** The access works, but Rome cannot tell which account it reaches. */
        AccountUnknown("account-unknown"),
        /** The access lacks a permission, as when the person left it out at the sign-in. */
        PermissionMissing("permission-missing"),
        /** A reason this app does not know, or none from an older instance. */
        Other(null),
    }

    /** A setting on the platform that stops some or all of what the connection does. */
    data class NeededSetting(
        /** Which setting, such as `github-app.install`, for wording it here. */
        val id: String,
        val params: Map<String, String> = emptyMap(),
        /** The instance's English wording, for an id this app does not know. */
        val text: String,
        /** The platform's page where it is changed. */
        val url: String? = null,
    )

    /** Whether [setting] is still to be changed, of all the account waits on. */
    fun waitsOn(setting: NeededSetting): Boolean = this is NeedsSetup && settings.any { it.id == setting.id && it.params == setting.params }

    companion object {
        /** Null for null; [Unknown] for a state this app does not know, so an account in it still shows. */
        fun of(json: JsonElement?): ConnectionStatus? {
            val o = json.obj() ?: return null
            return when (o["state"].str() ?: return null) {
                "working" -> Working
                "broken" -> Broken(o["reason"].str()?.let { reason -> BrokenReason.entries.firstOrNull { it.wire == reason } } ?: BrokenReason.Other)
                "needs-setup" -> NeedsSetup(
                    o["settings"].arr().mapNotNull { setting ->
                        val s = setting.obj() ?: return@mapNotNull null
                        NeededSetting(
                            id = s["id"].str() ?: return@mapNotNull null,
                            params = s["params"].obj()?.mapNotNull { (key, value) -> value.str()?.let { key to it } }?.toMap().orEmpty(),
                            text = s["text"].str() ?: return@mapNotNull null,
                            url = s["url"].webPage(),
                        )
                    },
                )
                else -> Unknown
            }
        }
    }
}

/** How to connect or reconnect: a setup to start, or why this Rome cannot. */
sealed interface ConnectAction {
    /** The path to POST to start the setup. */
    data class Start(val path: String) : ConnectAction

    data class Unavailable(val reason: String) : ConnectAction

    companion object {
        fun of(json: JsonElement?): ConnectAction? {
            val o = json.obj() ?: return null
            o["start"].str()?.let { return Start(it) }
            o["unavailable"].str()?.let { return Unavailable(it) }
            return null
        }
    }
}

/** What a setup asks next, as `GET /api/setups/:cid` answers it. */
sealed interface SetupStep {
    /** Open this page: a sign-in or an install. It may be relative to the instance. */
    data class OpenPage(val url: String) : SetupStep

    /** The setup works on its own; ask again. */
    data object Wait : SetupStep

    /** It asks for a form or shows a view that only the web draws. */
    data object OnTheWeb : SetupStep

    /** The account is connected. */
    data class Done(
        val connectionId: String?,
        /** The account a reconnect replaced with this one. */
        val ended: String?,
        /** The account a reconnect asked for when the sign-in reached another: that one is as it was. */
        val insteadOf: String? = null,
    ) : SetupStep

    data class Failed(val reason: String?) : SetupStep

    data object Cancelled : SetupStep

    companion object {
        fun of(state: JsonElement?): SetupStep {
            val o = state.obj()
            return when (o?.get("status").str()) {
                "awaiting-redirect" -> o?.get("url").str()?.let(::OpenPage) ?: Failed(null)
                "presenting" -> {
                    // A working view still waits on the guardian when it gives them something to open,
                    // follow or scan. A view that only offers one page on the web to approve on, as
                    // Slack's install does, opens it here and keeps waiting.
                    val view = o?.get("view").obj()
                    val links = view?.get("links").arr()
                    val steps = view?.get("steps").arr()
                    val qr = view?.get("qr").str() != null
                    val working = (view?.get("progress") as? JsonPrimitive)?.booleanOrNull == true
                    val link = links.singleOrNull()?.obj()?.get("url").str()
                    when {
                        working && steps.isEmpty() && !qr && links.isEmpty() -> Wait
                        working && steps.isEmpty() && !qr && link != null && link.lowercase().startsWith("https://") -> OpenPage(link)
                        else -> OnTheWeb
                    }
                }
                "awaiting-input" -> OnTheWeb
                "done" -> o?.get("grant").obj().let { Done(it?.get("connectionId").str(), it?.get("ended").str(), it?.get("insteadOf").str()) }
                "failed" -> Failed(o?.get("reason").str())
                "cancelled" -> Cancelled
                else -> Failed(null)
            }
        }
    }
}

/** A connect call's answer, whatever its status: whether it was 2xx, and its JSON. */
data class ConnectReply(val ok: Boolean, val body: JsonElement?) {
    fun string(key: String): String? = body.obj()?.get(key).str()
}
