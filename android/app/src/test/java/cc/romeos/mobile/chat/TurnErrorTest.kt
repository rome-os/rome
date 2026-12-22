package cc.romeos.mobile.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TurnErrorTest {
    @Test fun sortsErrorsAsIosDoes() {
        assertEquals(TurnError.Kind.NotSignedIn, TurnError("", provider = "openai", reason = "not_logged_in").kind)
        assertEquals(TurnError.Kind.Limit, TurnError("", code = "usage_limit").kind)
        assertEquals(TurnError.Kind.Limit, TurnError("", provider = "anthropic", reason = "quota_exhausted").kind)
        assertEquals(TurnError.Kind.AllAtLimit, TurnError("", reason = "quota_exhausted").kind)
        assertEquals(TurnError.Kind.ModelDenied, TurnError("", reason = "model_access_denied").kind)
        assertEquals(TurnError.Kind.NoProvider, TurnError("", reason = "no_available_provider").kind)
        assertEquals(TurnError.Kind.NoProvider, TurnError("", code = "model_provider_unavailable").kind)
        val other = TurnError("socket closed", didntFinish = true)
        assertEquals(TurnError.Kind.Other, other.kind)
        assertFalse(other.offersUsage)
        assertTrue(TurnError("", code = "usage_limit").offersUsage)
    }

    private fun switch(json: String) = ModelSwitch.of(Json.parseToJsonElement(json) as JsonObject)

    @Test fun saysEachModelSwitchAsIosDoes() {
        assertEquals(
            ModelSwitch.OneTurn("Sonnet 5.5"),
            switch("""{"from":"anthropic","to":"anthropic","reason":"model_limit","fromModel":"claude-opus-5-5[1m]","model":"claude-sonnet-5-5","oneTurn":true}"""),
        )
        assertEquals(
            ModelSwitch.ModelLimit("Opus 5.5", "Sonnet 5.5"),
            switch("""{"from":"anthropic","to":"anthropic","fromModel":"claude-opus-5-5","model":"claude-sonnet-5-5"}"""),
        )
        assertEquals(ModelSwitch.SignInFailed("Claude", "Codex"), switch("""{"from":"anthropic","to":"openai","reason":"login","model":"gpt-5.5"}"""))
        assertEquals(ModelSwitch.Unavailable("Codex", "Claude"), switch("""{"from":"openai","to":"anthropic","reason":"temporary","model":"claude-opus-5"}"""))
        assertEquals(ModelSwitch.QuotaRanOut("Claude", "Codex"), switch("""{"from":"anthropic","to":"openai","model":"gpt-5.5"}"""))
        // A model newer than the app reads by the name the server sends.
        assertEquals(
            ModelSwitch.ModelLimit("Next A", "Next B"),
            switch("""{"from":"anthropic","to":"anthropic","fromModel":"next-a","fromModelName":"Next A","model":"next-b","modelName":"Next B"}"""),
        )
        // An unknown model keeps its id; an unknown provider leaves only the model.
        assertEquals(ModelSwitch.Switched("future-model"), switch("""{"from":"x","to":"y","model":"future-model"}"""))
        assertNull(switch("""{"from":"anthropic","to":"openai"}"""))
    }
}
