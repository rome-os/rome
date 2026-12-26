package cc.romeos.mobile.ui

import cc.romeos.mobile.ui.VoiceBars.Shown
import cc.romeos.mobile.voice.ConversationState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceBarsTest {
    @Test fun mutedWinsOverWhatRomeDoes() {
        assertEquals(Shown.Muted, VoiceBars.shown(ConversationState.Speaking, muted = true))
        assertEquals(Shown.Speaking, VoiceBars.shown(ConversationState.Speaking, muted = false))
    }

    @Test fun barsFollowTheVoiceAndRestWhenMuted() {
        for (index in 0 until VoiceBars.COUNT) {
            assertEquals(0f, VoiceBars.height(Shown.Muted, index, 1f, 1f, still = false))
            assertEquals(0f, VoiceBars.height(Shown.Listening, index, 1f, 0f, still = false))
            assertTrue(VoiceBars.height(Shown.Thinking, index, 1f, 0f, still = false) in 0.12f..0.43f)
            // With animations removed the bars never move, whatever is said.
            assertEquals(VoiceBars.height(Shown.Speaking, index, 1f, 1f, still = true), VoiceBars.height(Shown.Speaking, index, 9f, 0f, still = true))
        }
    }
}
