package cc.romeos.mobile.settings

import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.AiToolsStatus.DefaultState
import cc.romeos.mobile.net.AiToolsStatus.Provider
import cc.romeos.mobile.net.AiToolsStatus.Usage
import cc.romeos.mobile.net.AiToolsStatus.Window
import cc.romeos.mobile.net.instantOf
import cc.romeos.mobile.settings.AiDefaultDialog.Choice
import cc.romeos.mobile.settings.AiDefaultDialog.Message
import java.time.Duration
import java.time.Instant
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
        assertEquals(AiAccountLine.State.ApiKey, AiAccountLine.of(key).state)
        assertEquals(AiAccountLine.Action.None, AiAccountLine.of(key).action)
    }

    @Test fun theTightestWindowIsTheUsageShown() {
        assertEquals(AiUsed(40, fiveHour = false), AiUsed.of(Usage(fiveHour = Window(12.0), sevenDay = Window(40.0))))
        assertEquals(AiUsed(100, fiveHour = true), AiUsed.of(Usage(fiveHour = Window(130.0))))
        assertEquals(null, AiUsed.of(Usage()))
    }

    private val now = Instant.parse("2030-01-01T00:00:00Z")

    private fun bars(usage: Usage?) = AiUsageBar.of(Provider(loggedIn = true, usage = usage), true, now)

    @Test fun anAccountHasABarForEachWindowItReports() {
        val (five, seven) = AiUsageBar.Window.FiveHour to AiUsageBar.Window.SevenDay
        assertEquals(listOf(five, seven), bars(claudeIn.usage).map { it.window })
        // A plan with a weekly limit only: one bar.
        assertEquals(listOf(seven), bars(Usage(sevenDay = Window(40.0))).map { it.window })
        assertEquals(listOf(seven), bars(Usage(fiveHour = Window(), sevenDay = Window(40.0))).map { it.window })
        assertTrue(bars(Usage()).isEmpty())
        assertTrue(bars(null).isEmpty())
        // A failed read's windows may be old.
        assertTrue(bars(Usage(sevenDay = Window(40.0), error = "HTTP 500")).isEmpty())
    }

    @Test fun onlyALoggedInAccountShowsItsUsage() {
        assertTrue(AiUsageBar.of(claudeIn, false, now).isEmpty())
        assertTrue(AiUsageBar.of(claudeIn.copy(loggedIn = false), true, now).isEmpty())
        assertTrue(AiUsageBar.of(claudeIn.copy(needsReauth = true), true, now).isEmpty())
        assertTrue(AiUsageBar.of(claudeIn.copy(authMethod = "environment"), true, now).isEmpty())
        // At its quota the bars stay.
        assertEquals(2, AiUsageBar.of(claudeIn.copy(quotaExhausted = true), true, now).size)
    }

    @Test fun aBarComparesItsUsageWithTheTimePassed() {
        // Half of the 7 days have passed.
        fun bar(used: Double) = bars(Usage(sevenDay = Window(used, now.plus(Duration.ofHours(84)).toString()))).single()
        assertEquals(50.0, bar(20.0).elapsedPercent!!, 0.001)
        assertEquals(Duration.ofHours(84), bar(20.0).resetsIn)
        assertEquals(AiUsageBar.Tone.Success, bar(40.0).tone)
        assertEquals(AiUsageBar.Tone.Success, bar(59.0).tone)
        assertEquals(AiUsageBar.Tone.Warning, bar(60.0).tone)
        assertEquals(AiUsageBar.Tone.Warning, bar(89.0).tone)
        assertEquals(AiUsageBar.Tone.Destructive, bar(90.0).tone)
        assertEquals(100.0, bar(130.0).usedPercent, 0.0)
        // Early in the window, slightly ahead is not a warning: 20 of 168 hours have passed.
        val early = bars(Usage(sevenDay = Window(14.0, now.plus(Duration.ofHours(148)).toString()))).single()
        assertEquals(AiUsageBar.Tone.Success, early.tone)
        // No reset time: only the 90% counts.
        assertEquals(AiUsageBar.Tone.Success, bars(Usage(sevenDay = Window(89.0))).single().tone)
        assertEquals(AiUsageBar.Tone.Destructive, bars(Usage(sevenDay = Window(90.0))).single().tone)
        // A reset that has passed says no time left.
        val past = bars(Usage(sevenDay = Window(50.0, now.minusSeconds(60).toString()))).single()
        assertEquals(null, past.resetsIn)
        assertEquals(100.0, past.elapsedPercent!!, 0.0)
    }

    @Test fun aResetTimeWithAnOffsetReads() {
        // Claude's own format, which the server passes on.
        assertEquals(Instant.parse("2026-05-20T02:50:01.145293Z"), instantOf("2026-05-20T02:50:01.145293+00:00"))
        assertEquals(Instant.parse("2026-05-20T02:50:01Z"), instantOf("2026-05-20T10:50:01+08:00"))
        assertEquals(now, instantOf("2030-01-01T00:00:00Z"))
        assertEquals(null, instantOf("soon"))
        assertEquals(Duration.ofHours(84), bars(Usage(sevenDay = Window(20.0, "2030-01-04T12:00:00.000000+00:00"))).single().resetsIn)
    }

    @Test fun aChatGptApiKeyShowsNoUsage() {
        val key = Provider(loggedIn = true, authMode = "apikey", usage = Usage(sevenDay = Window(40.0)))
        assertTrue(AiUsageBar.of(key, true, now).isEmpty())
        assertEquals(1, AiUsageBar.of(key.copy(authMode = "chatgpt"), true, now).size)
        assertEquals(AiSummary.Ready("openai", null), AiSummary.of(status(codex = key, default = "openai"), true, null))
        // It can still be logged out of.
        assertEquals(AiAccountLine.Action.LogOut, AiAccountLine.of(key).action)
    }

    @Test fun theTimeLeftShowsItsTwoLargestUnits() {
        assertEquals(AiTimeLeft(4, 6, 0), AiTimeLeft.of(Duration.ofDays(4).plusHours(6).plusMinutes(59)))
        assertEquals(AiTimeLeft(0, 2, 10), AiTimeLeft.of(Duration.ofMinutes(130).plusSeconds(59)))
        assertEquals(AiTimeLeft(0, 0, 1), AiTimeLeft.of(Duration.ofSeconds(20)))
    }

    @Test fun anAccountsLineOffersWhatItCanDo() {
        assertEquals(AiAccountLine.Action.LogIn, AiAccountLine.of(out).action)
        assertEquals(AiAccountLine.Action.LogInOrOut, AiAccountLine.of(Provider(loggedIn = true, needsReauth = true)).action)
        val quota = AiAccountLine.of(Provider(loggedIn = true, quotaExhausted = true))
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
