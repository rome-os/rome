package cc.romeos.mobile.widget

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetModelTest {
    private fun json(text: String) = Json.parseToJsonElement(text)

    @Test fun readsAndWritesByPointer() {
        val data = json("""{"answers":[{"values":[],"text":""}],"a~b":{"c/d":1}}""")
        assertEquals(JsonPrimitive(1), WidgetModel.get(data, "/a~0b/c~1d"))
        val written = WidgetModel.set(data, "/answers/0/values", JsonArray(listOf(JsonPrimitive("Tea"))))
        assertEquals(json("""["Tea"]"""), WidgetModel.get(written, "/answers/0/values"))
        assertEquals(json("""{"x":{"y":true}}"""), WidgetModel.set(JsonObject(emptyMap()), "/x/y", JsonPrimitive(true)))
        assertNull(WidgetModel.get(data, "/answers/3"))
    }

    @Test fun stringsAreLiteralReadOrRomesOwn() {
        val data = json("""{"items":[{"name":"Oats"}],"n":7}""")
        val host = { name: String -> if (name == "send") "Send" else "" }
        assertEquals("Hi", WidgetModel.string(JsonPrimitive("Hi"), data, null, host))
        assertEquals("Send", WidgetModel.string(json("""{"string":"send"}"""), data, null, host))
        assertEquals("7", WidgetModel.string(json("""{"path":"/n"}"""), data, null, host))
        // Inside a list item a path without a leading slash reads from the item.
        assertEquals("Oats", WidgetModel.string(json("""{"path":"name"}"""), data, "/items/0", host))
    }

    @Test fun deviceCardLabelsUseTheReadersLanguageAndKeepUnknownWordsInEnglish() {
        val data = json("""{"romeStrings":{"notNow":"Not now","connect":"Connect","someday":"Someday"},"title":"Device"}""")
        val host = mapOf("notNow" to "以后再说", "connect" to "连接")
        val localized = WidgetModel.withRomeWords(data, host)
        fun label(path: String) = WidgetModel.string(json("""{"path":"$path"}"""), localized, null) { host[it].orEmpty() }

        assertEquals("以后再说", label("/romeStrings/notNow"))
        assertEquals("连接", label("/romeStrings/connect"))
        assertEquals("Someday", label("/romeStrings/someday"))
        assertEquals("Device", label("/title"))
        assertEquals(JsonPrimitive("Connect"), WidgetModel.get(data, "/romeStrings/connect"))
    }

    @Test fun cardsWithoutRomeStringsKeepTheirOwnData() {
        val data = json("""{"connect":"Connect","items":[{"romeStrings":{"connect":"Connect"}}]}""")
        assertEquals(data, WidgetModel.withRomeWords(data, mapOf("connect" to "连接")))
    }

    @Test fun aQuestionCardSendsOnlyOnceAnswered() {
        val checks = json("""[{"condition":{"call":"or","args":{"values":[
            {"call":"required","args":{"value":{"path":"/answers/0/values"}}},
            {"call":"required","args":{"value":{"path":"/answers/0/text"}}}]}},"message":""}]""")
        val empty = json("""{"answers":[{"values":[],"text":"  "}]}""")
        assertFalse(WidgetModel.passes(checks, empty, null))
        assertTrue(WidgetModel.passes(checks, WidgetModel.set(empty, "/answers/0/text", JsonPrimitive("mine")), null))
        assertTrue(WidgetModel.passes(checks, WidgetModel.set(empty, "/answers/0/values", json("""["Tea"]""")), null))
        // A rule this reader does not know never lets the card send.
        assertFalse(WidgetModel.passes(json("""[{"condition":{"call":"regex","args":{}},"message":""}]"""), empty, null))
    }

    @Test fun anEventsContextReadsItsPaths() {
        val data = json("""{"answers":[{"values":["Tea"],"text":""}]}""")
        val context = WidgetModel.context(json("""{"answers":{"path":"/answers"},"kind":"drink"}"""), data, null)
        assertEquals(json("""{"answers":[{"values":["Tea"],"text":""}],"kind":"drink"}"""), context)
    }

    @Test fun appPathsAndLinksAreChecked() {
        assertTrue(WidgetModel.isAppPath("days/2026-11-11"))
        assertFalse(WidgetModel.isAppPath("../secrets"))
        assertFalse(WidgetModel.isAppPath("a//b"))
        assertFalse(WidgetModel.isAppPath("a/%2e%2e"))
        assertTrue(WidgetModel.isHref("https://example.com"))
        assertTrue(WidgetModel.isHref("maps://?q=Rome"))
        assertFalse(WidgetModel.isHref("http://example.com"))
    }

    @Test fun aCardsAnswersSurviveItsRowLeavingTheScreen() {
        val picked = WidgetModel.set(json("""{"answers":[{"values":[],"text":""}]}"""), "/answers/0/values", json("""["Tea"]"""))
        assertEquals(picked, WidgetModel.restore(WidgetModel.save(picked)))
        assertNull(WidgetModel.restore("not json"))
    }

    @Test fun componentsAreKeptById() {
        val model = WidgetModel(json("""{"components":[{"id":"root","component":"Column","children":["t"]},{"id":"t","component":"Text","text":"x"}],"data":{"a":1}}""") as JsonObject)
        assertEquals(setOf("root", "t"), model.components.keys)
        assertEquals(json("""{"a":1}"""), model.initialData)
    }
}
