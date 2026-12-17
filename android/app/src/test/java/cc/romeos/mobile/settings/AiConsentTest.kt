package cc.romeos.mobile.settings

import cc.romeos.mobile.auth.MemoryStore
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.AiToolsStatus
import cc.romeos.mobile.net.ROME_CREDITS
import cc.romeos.mobile.net.VoiceInputInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The consent page before Chat and Settings › AI and your data: who receives what, and when the page asks. */
class AiConsentTest {
    private fun status(claude: Boolean = false, codex: Boolean = false, default: String?) = AiToolsStatus(
        claude = AiToolsStatus.Provider(loggedIn = claude),
        codex = AiToolsStatus.Provider(loggedIn = codex),
        defaultProvider = AiToolsStatus.DefaultState(provider = default),
    )

    @Test fun consentIsKeptUntilSignOut() {
        val store = MemoryStore()
        val consent = AiConsent(store)
        assertFalse(consent.given.value)
        consent.give()
        assertTrue(consent.given.value)
        // Kept across launches.
        assertTrue(AiConsent(store).given.value)
        // Sign-out: the next account agrees again.
        consent.forget()
        assertFalse(consent.given.value)
        assertFalse(AiConsent(store).given.value)
    }

    /** Sign-out clears the sign-in's whole store, the consent with it. */
    @Test fun aClearedStoreAsksAgain() {
        val store = MemoryStore()
        AiConsent(store).give()
        store.clear()
        assertFalse(AiConsent(store).given.value)
    }

    /** A local Rome's test guardian: held for the run, never stored. */
    @Test fun anAssumedConsentIsNotStored() {
        val store = MemoryStore()
        val consent = AiConsent(store)
        consent.assume(true)
        assertTrue(consent.given.value)
        assertNull(store.get(AiConsent.KEY))
    }

    @Test fun theDefaultModelIsNamedFirst() {
        assertEquals(listOf(AiAccount.Claude), AiDataSharing.of(status(claude = true, default = "anthropic"), null).models)
        assertEquals(listOf(AiAccount.ChatGpt, AiAccount.Claude), AiDataSharing.of(status(claude = true, codex = true, default = "openai"), null).models)
    }

    @Test fun romeCreditsRunOnOpenAI() {
        assertEquals(listOf(AiAccount.ChatGpt), AiDataSharing.of(status(default = ROME_CREDITS), null).models)
    }

    /** A chat can stay on the other logged-in account, so it receives data too. */
    @Test fun anotherLoggedInAccountIsNamedToo() {
        assertEquals(listOf(AiAccount.Claude, AiAccount.ChatGpt), AiDataSharing.of(status(codex = true, default = "anthropic"), null).models)
    }

    /** Not read yet, or nothing set up: no company, so the page names both as either. */
    @Test fun anUnknownModelNamesNone() {
        assertTrue(AiDataSharing.of(null, null).models.isEmpty())
        assertTrue(AiDataSharing.of(status(default = null), null).models.isEmpty())
    }

    @Test fun theSpeechProviderIsNamedWhenRomeCloudNamesIt() {
        assertEquals("Soniox", AiDataSharing.of(null, VoiceInputInfo(available = true, place = VoiceInputInfo.Place(provider = " Soniox ", host = "stt.example.com"))).speech)
        assertNull(AiDataSharing.of(null, VoiceInputInfo(available = true, place = VoiceInputInfo.Place(provider = " "))).speech)
        assertNull(AiDataSharing.of(null, null).speech)
    }
}
