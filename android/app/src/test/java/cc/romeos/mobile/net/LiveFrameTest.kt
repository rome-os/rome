package cc.romeos.mobile.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LiveFrameTest {
    @Test fun readsAConfirmation() {
        assertEquals(LiveFrame.Subscribed("chat.session:c1"), LiveFrame.parse("""{"type":"subscribed","topic":"chat.session:c1"}"""))
    }

    @Test fun readsAMessage() {
        val frame = LiveFrame.parse(
            """{"type":"event","topic":"chat.session:c1","event":"message_insert",
            "data":{"id":"m1","sessionId":"c1","turnId":"t1","role":"assistant","content":"[]","createdAt":"2026-12-15T00:00:00Z","extra":1}}""",
        ) as LiveFrame.Event
        assertEquals("m1", (frame.event as LiveEvent.MessageInsert).message.id)
    }

    @Test fun readsRunning() {
        assertEquals(
            LiveFrame.Event("t", LiveEvent.Running("c1", false)),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"session_running","data":{"sessionId":"c1","running":false}}"""),
        )
    }

    @Test fun ignoresWritingEvents() {
        assertNull(
            LiveFrame.parse("""{"type":"event","topic":"t","event":"message_writing","data":{"sessionId":"c1","turnId":"x","mode":"exact","writing":true}}"""),
        )
    }

    @Test fun readsMarksAndSettledCards() {
        assertEquals(
            LiveFrame.Event("t", LiveEvent.Reaction("c1", "m1", "👍")),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"message_reaction","data":{"sessionId":"c1","messageId":"m1","reaction":"👍"}}"""),
        )
        assertEquals(
            LiveFrame.Event("t", LiveEvent.Status("c1", "m1", null)),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"message_status","data":{"sessionId":"c1","messageId":"m1","status":null}}"""),
        )
        assertEquals(
            LiveFrame.Event("t", LiveEvent.CardSettled("c1")),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"chat_card_settled","data":{"sessionId":"c1","card":{"kind":"approval","id":"a"}}}"""),
        )
    }

    @Test fun readsASuggestion() {
        assertEquals(
            LiveFrame.Event("t", LiveEvent.PromptSuggestion("c1", "run the tests")),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"prompt_suggestion","data":{"sessionId":"c1","text":"run the tests"}}"""),
        )
        assertEquals(
            LiveFrame.Event("t", LiveEvent.PromptSuggestion("c1", null)),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"prompt_suggestion","data":{"sessionId":"c1","text":null}}"""),
        )
    }

    @Test fun readsTheAgentPagesEvents() {
        assertEquals(
            LiveFrame.Event("t", LiveEvent.TasksChanged("c1", list = false)),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"tasks_changed","data":{"chatId":"c1","list":false}}"""),
        )
        assertEquals(
            LiveFrame.Event("t", LiveEvent.TasksChanged("c1", list = true)),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"tasks_changed","data":{"chatId":"c1","follows":true}}"""),
        )
        // The task chats it names, for task links: empty when only a check, a routine or a follow changed.
        assertEquals(
            LiveFrame.Event("t", LiveEvent.TasksChanged("c1", list = false, taskIds = listOf("t1", "t2"))),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"tasks_changed","data":{"chatId":"c1","list":false,"taskIds":["t1","t2"]}}"""),
        )
        assertEquals(
            LiveFrame.Event("t", LiveEvent.TasksChanged("c1", list = true, taskIds = emptyList())),
            LiveFrame.parse("""{"type":"event","topic":"t","event":"tasks_changed","data":{"chatId":"c1","taskIds":[]}}"""),
        )
        assertEquals(LiveFrame.Event("t", LiveEvent.OutputsChanged("c1")), LiveFrame.parse("""{"type":"event","topic":"t","event":"outputs_changed","data":{"chatId":"c1"}}"""))
        val activity = LiveFrame.parse("""{"type":"event","topic":"concierge.activity","event":"concierge_activity","data":{"chatId":"c1","activity":{"kind":"working"},"at":12}}""") as LiveFrame.Event
        assertEquals(12.0, (activity.event as LiveEvent.Activity).at)
        assertEquals(LiveFrame.Event("t", LiveEvent.AgentName(null)), LiveFrame.parse("""{"type":"event","topic":"t","event":"agent_name_changed","data":{"agentName":"  "}}"""))
    }

    @Test fun skipsWhatItDoesNotRead() {
        assertNull(LiveFrame.parse("""{"type":"event","topic":"t","event":"inputs_settled","data":{"chatId":"c1"}}"""))
        assertNull(LiveFrame.parse("not json"))
        assertNull(LiveFrame.parse("""{"type":"event","topic":"t","event":"session_running","data":{"sessionId":"c1"}}"""))
    }
}
