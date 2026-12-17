package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.ROME_CREDITS
import kotlin.math.roundToInt

// What Settings' AI Tools row and page say about the AI model, as iOS's AIModel.swift decides
// it (docs/domains/agents.md#default-provider). The decisions live here; the words are the UI's.

/** How a line about the AI model reads: plain, a warning (it waits on a quota) or a danger (it needs the guardian). */
enum class AiTone { Plain, Warning, Danger }

/** The tightest usage window: [percent] of 5 hours ([fiveHour]) or of 7 days used. */
data class AiUsed(val percent: Int, val fiveHour: Boolean) {
    companion object {
        fun of(usage: AiToolsStatus.Usage?): AiUsed? {
            val windows = listOfNotNull(
                usage?.fiveHour?.usedPercent?.let { it to true },
                usage?.sevenDay?.usedPercent?.let { it to false },
            )
            val tightest = windows.maxByOrNull { it.first } ?: return null
            return AiUsed(tightest.first.coerceIn(0.0, 100.0).roundToInt(), tightest.second)
        }
    }
}

/** What Settings' AI Tools row says: the default model, and whether chats can run on it. */
sealed interface AiSummary {
    /** Not read yet. */
    data object Loading : AiSummary

    /** The default runs; [used] is its tightest window, when shown. */
    data class Ready(val provider: String, val used: AiUsed?) : AiSummary

    /** The default waits on its quota, until a time when one is known. */
    data class Paused(val provider: String, val until: String?) : AiSummary

    /** The default needs the guardian to log in: [expired] once it was. */
    data class NeedsLogin(val provider: String, val expired: Boolean) : AiSummary

    /** No account logged in and Rome credits not chosen: chats cannot reply. */
    data object NotSetUp : AiSummary

    /** Rome credits are the default, with what is left when it is known. */
    data class Credits(val dollars: Double?) : AiSummary

    val tone: AiTone
        get() = when (this) {
            is Paused -> AiTone.Warning
            is NeedsLogin, NotSetUp -> AiTone.Danger
            else -> AiTone.Plain
        }

    /** The provider the summary names, for a server that has set no default yet. */
    val named: String?
        get() = when (this) {
            is Ready -> provider
            is Paused -> provider
            is NeedsLogin -> provider
            is Credits -> ROME_CREDITS
            Loading, NotSetUp -> null
        }

    companion object {
        /** Reads the row from the status. A server that has set no default yet runs a logged-in account, Claude first. */
        fun of(status: AiToolsStatus?, showsUsage: Boolean, credits: Double?): AiSummary {
            status ?: return Loading
            val loggedIn = listOf(AiAccount.Claude, AiAccount.ChatGpt).filter { status.provider(it)?.loggedIn == true }
            val provider = status.defaultProvider?.provider ?: loggedIn.firstOrNull()?.wire ?: return NotSetUp
            if (provider == ROME_CREDITS) return Credits(credits)
            // The last account logged out and no credits took over: nothing runs.
            val expired = AiAccount.entries.any { status.provider(it)?.needsReauth == true }
            if (loggedIn.isEmpty() && !expired) return NotSetUp
            val account = AiAccount.of(provider)?.let(status::provider) ?: return Ready(provider, null)
            return when {
                account.needsReauth == true -> NeedsLogin(provider, expired = true)
                account.loggedIn == false -> NeedsLogin(provider, expired = false)
                account.quotaExhausted == true -> Paused(provider, account.quotaExhaustedUntil)
                else -> Ready(provider, if (showsUsage && !account.usesApiKey) AiUsed.of(account.usage) else null)
            }
        }
    }
}

/** What an account's row on the AI Tools page says, and the button it offers. */
data class AiAccountLine(val state: State, val used: AiUsed? = null, val quotaUntil: String? = null) {
    enum class State { Loading, ApiKey, ApiKeyNeedsUpdate, Expired, NotLoggedIn, LoggedIn, QuotaUsedUp }

    /** `LogInOrOut`: an expired login, which the server still counts as signed in. */
    enum class Action { LogIn, LogOut, LogInOrOut, None }

    val action: Action
        get() = when (state) {
            State.Expired -> Action.LogInOrOut
            State.NotLoggedIn -> Action.LogIn
            State.LoggedIn, State.QuotaUsedUp -> Action.LogOut
            State.Loading, State.ApiKey, State.ApiKeyNeedsUpdate -> Action.None
        }

    val tone: AiTone
        get() = when (state) {
            State.ApiKeyNeedsUpdate, State.Expired -> AiTone.Danger
            State.QuotaUsedUp -> AiTone.Warning
            else -> AiTone.Plain
        }

    companion object {
        fun of(provider: AiToolsStatus.Provider?, showsUsage: Boolean): AiAccountLine = when {
            provider == null -> AiAccountLine(State.Loading)
            // An API key is managed on the web: it has no login or usage here.
            provider.usesApiKey -> AiAccountLine(if (provider.needsReauth == true) State.ApiKeyNeedsUpdate else State.ApiKey)
            provider.needsReauth == true -> AiAccountLine(State.Expired)
            provider.loggedIn != true -> AiAccountLine(State.NotLoggedIn)
            provider.quotaExhausted == true -> AiAccountLine(State.QuotaUsedUp, quotaUntil = provider.quotaExhaustedUntil)
            else -> AiAccountLine(State.LoggedIn, used = if (showsUsage) AiUsed.of(provider.usage) else null)
        }
    }
}

/**
 * What the AI Tools page asks before the default changes: making an account the default, or a
 * logout that moves it. While chats follow the default it asks whether they move too, as two
 * actions; with none, one action.
 */
data class AiDefaultDialog(val subject: Subject, val message: Message, val choices: List<Choice>, val otherExpired: Boolean = false) {
    sealed interface Subject {
        data class SetDefault(val provider: String) : Subject

        data class LogOut(val account: AiAccount) : Subject
    }

    enum class Choice {
        /** The chats that follow the default move with it. */
        MoveAll,

        /** They stay where they run, pinned there. */
        KeepChats,

        /** No choice to ask: nothing else moves. */
        Only,

        /** No choice to ask, and chats stop. */
        OnlyDestructive,
        ;

        /** Whether the chats that follow the default move, as the route takes it. */
        val moveExisting: Boolean get() = this != KeepChats
    }

    enum class Message { NewChatsUse, LogsOutHereOnly, ChatsAskToLogIn, OtherBecomesDefault, CreditsBecomeDefault, ChatsPause }

    /** With a choice to move chats, the message adds that a chat whose owner picked a model keeps it. */
    val ownerPicksKeep: Boolean get() = Choice.MoveAll in choices

    companion object {
        fun setDefault(provider: String, state: AiToolsStatus.DefaultState?) = AiDefaultDialog(
            Subject.SetDefault(provider),
            Message.NewChatsUse,
            if ((state?.followingChats ?: 0) > 0) listOf(Choice.MoveAll, Choice.KeepChats) else listOf(Choice.Only),
        )

        /**
         * Logging out of `account`, as the web words it: the other account takes the default, an
         * expired one too; with none, Rome credits when they can run; otherwise the chats pause.
         */
        fun logOut(account: AiAccount, state: AiToolsStatus.DefaultState?, otherExpired: Boolean): AiDefaultDialog {
            val subject = Subject.LogOut(account)
            state ?: return AiDefaultDialog(subject, Message.LogsOutHereOnly, listOf(Choice.OnlyDestructive))
            val other = account.other
            val otherIn = if (other == AiAccount.Claude) state.signedIn?.anthropic == true else state.signedIn?.openai == true
            val moves = state.provider == account.wire
            val asks = if ((state.followingChats ?: 0) > 0) listOf(Choice.MoveAll, Choice.KeepChats) else listOf(Choice.Only)
            return when {
                otherIn && !moves -> AiDefaultDialog(subject, Message.ChatsAskToLogIn, listOf(Choice.Only))
                moves && otherIn -> AiDefaultDialog(subject, Message.OtherBecomesDefault, asks, otherExpired)
                moves && state.romeCreditsUsable == true -> AiDefaultDialog(subject, Message.CreditsBecomeDefault, asks)
                else -> AiDefaultDialog(subject, Message.ChatsPause, listOf(Choice.OnlyDestructive))
            }
        }

        /**
         * Whether Rome credits can become the default, as the server decides: usable, and signed in
         * as a provider, which they are only while no account is (an expired login still counts).
         */
        fun creditsEligible(state: AiToolsStatus.DefaultState?): Boolean {
            if (state?.romeCreditsUsable != true) return false
            state.signedIn?.romeCredits?.let { return it }
            return state.signedIn?.anthropic != true && state.signedIn?.openai != true
        }
    }
}
