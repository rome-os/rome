package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.AiToolsStatus.DefaultState
import cc.romeos.mobile.net.AiToolsStatus.Provider
import cc.romeos.mobile.net.AiToolsStatus.Usage
import cc.romeos.mobile.net.AiToolsStatus.Window
import cc.romeos.mobile.settings.AiDefaultDialog.Choice
import cc.romeos.mobile.settings.AiDefaultDialog.Message
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AiModelTest {
    private val claudeIn = Provider(loggedIn = true, usage = Usage(fiveHour = Window(12.4), sevenDay = Window(4.0)))
    private val out = Provider(loggedIn = false)

    private fun status(claude: Provider? = out, codex: Provider? = out, default: String? = null, following: Int = 0, credits: Boolean = false) =
        AiToolsStatus(
            claude = claude,
            codex = codex,
            defaultProvider = DefaultState(
                provider = default,
                signedIn = DefaultState.SignedIn(anthropic = claude?.loggedIn, openai = codex?.loggedIn),
                romeCreditsUsable = credits,
                followingChats = following,
            ),
        )

    @Test fun theSummaryFollowsTheDefaultsState() {
        assertEquals(AiSummary.Loading, AiSummary.of(null, true, null))
        assertEquals(AiSummary.NotSetUp, AiSummary.of(status(), true, null))
        assertEquals(AiSummary.Ready("anthropic", AiUsed(12, fiveHour = true)), AiSummary.of(status(claude = claudeIn, default = "anthropic"), true, null))
        assertEquals(AiSummary.Ready("anthropic", null), AiSummary.of(status(claude = claudeIn, default = "anthropic"), false, null))
        assertEquals(
            AiSummary.Paused("anthropic", "2030-01-01T00:00:00Z"),
            AiSummary.of(status(claude = Provider(loggedIn = true, quotaExhausted = true, quotaExhaustedUntil = "2030-01-01T00:00:00Z"), default = "anthropic"), true, null),
        )
        assertEquals(AiSummary.NeedsLogin("openai", expired = true), AiSummary.of(status(codex = Provider(loggedIn = true, needsReauth = true), default = "openai"), true, null))
        assertEquals(AiSummary.Credits(2.0), AiSummary.of(status(default = "rome_credits"), true, 2.0))
    }

    @Test fun withNoDefaultYetALoggedInAccountRunsClaudeFirst() {
        val both = status(claude = claudeIn, codex = Provider(loggedIn = true)).copy(defaultProvider = null)
        assertEquals("anthropic", AiSummary.of(both, true, null).named)
    }

    @Test fun anApiKeyShowsNoUsage() {
        val key = Provider(loggedIn = true, authMethod = "stored-compatible", usage = Usage(fiveHour = Window(50.0)))
        assertEquals(AiSummary.Ready("anthropic", null), AiSummary.of(status(claude = key, default = "anthropic"), true, null))
        assertEquals(AiAccountLine.State.ApiKey, AiAccountLine.of(key, true).state)
        assertEquals(AiAccountLine.Action.None, AiAccountLine.of(key, true).action)
    }

    @Test fun theTightestWindowIsTheUsageShown() {
        assertEquals(AiUsed(40, fiveHour = false), AiUsed.of(Usage(fiveHour = Window(12.0), sevenDay = Window(40.0))))
        assertEquals(AiUsed(100, fiveHour = true), AiUsed.of(Usage(fiveHour = Window(130.0))))
        assertEquals(null, AiUsed.of(Usage()))
    }

    @Test fun anAccountsLineOffersWhatItCanDo() {
        assertEquals(AiAccountLine.Action.LogIn, AiAccountLine.of(out, true).action)
        assertEquals(AiAccountLine.Action.LogInOrOut, AiAccountLine.of(Provider(loggedIn = true, needsReauth = true), true).action)
        val quota = AiAccountLine.of(Provider(loggedIn = true, quotaExhausted = true), true)
        assertEquals(AiAccountLine.State.QuotaUsedUp, quota.state)
        assertEquals(AiTone.Warning, quota.tone)
        assertEquals(AiAccountLine.Action.LogOut, quota.action)
    }

    @Test fun makingADefaultAsksAboutTheChatsThatFollowIt() {
        val asks = AiDefaultDialog.setDefault("openai", status(following = 3).defaultProvider)
        assertEquals(listOf(Choice.MoveAll, Choice.KeepChats), asks.choices)
        assertTrue(asks.ownerPicksKeep)
        val plain = AiDefaultDialog.setDefault("openai", status().defaultProvider)
        assertEquals(listOf(Choice.Only), plain.choices)
        assertFalse(plain.ownerPicksKeep)
        assertFalse(Choice.KeepChats.moveExisting)
    }

    @Test fun aLogoutSaysWhereTheDefaultGoes() {
        val both = status(claude = claudeIn, codex = Provider(loggedIn = true), default = "openai", following = 2)
        assertEquals(Message.ChatsAskToLogIn, AiDefaultDialog.logOut(AiAccount.Claude, both.defaultProvider, false).message)
        val moving = AiDefaultDialog.logOut(AiAccount.ChatGpt, both.defaultProvider, otherExpired = true)
        assertEquals(Message.OtherBecomesDefault, moving.message)
        assertEquals(listOf(Choice.MoveAll, Choice.KeepChats), moving.choices)
        assertTrue(moving.otherExpired)
        val credits = status(claude = claudeIn, default = "anthropic", credits = true)
        assertEquals(Message.CreditsBecomeDefault, AiDefaultDialog.logOut(AiAccount.Claude, credits.defaultProvider, false).message)
        val pause = AiDefaultDialog.logOut(AiAccount.Claude, status(claude = claudeIn, default = "anthropic").defaultProvider, false)
        assertEquals(Message.ChatsPause, pause.message)
        assertEquals(listOf(Choice.OnlyDestructive), pause.choices)
        assertEquals(Message.LogsOutHereOnly, AiDefaultDialog.logOut(AiAccount.Claude, null, false).message)
    }

    @Test fun creditsCanBeTheDefaultOnlyWithNoAccountSignedIn() {
        assertTrue(AiDefaultDialog.creditsEligible(status(credits = true).defaultProvider))
        assertFalse(AiDefaultDialog.creditsEligible(status(claude = claudeIn, credits = true).defaultProvider))
        assertFalse(AiDefaultDialog.creditsEligible(status().defaultProvider))
        assertTrue(AiDefaultDialog.creditsEligible(DefaultState(romeCreditsUsable = true, signedIn = DefaultState.SignedIn(anthropic = true, romeCredits = true))))
    }
}
