package cc.romeos.mobile.settings

import cc.romeos.mobile.auth.MemoryStore
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LanguageSyncTest {
    private val store = MemoryStore()
    private val sync = LanguageSync(store)
    private val written = mutableListOf<String>()

    private suspend fun check(current: String, guardian: Boolean = true, fails: Boolean = false) =
        sync.check("me.romeos.cc", current, isGuardian = { guardian }) {
            if (fails) error("offline")
            written += it
        }

    @Test fun theServerCodeIsZhCnForAnyChineseElseEnglish() {
        assertEquals("zh-CN", LanguageSync.code("zh"))
        assertEquals("en", LanguageSync.code("en"))
        assertEquals("en", LanguageSync.code("fr"))
        assertEquals("en", LanguageSync.code(null))
    }

    @Test fun aFirstSightOnlyRemembers() = runTest {
        check("zh-CN")
        assertTrue(written.isEmpty())
        assertEquals("zh-CN", store.get(LanguageSync.key("me.romeos.cc")))
    }

    @Test fun aChangeIsWrittenOnceAndRemembered() = runTest {
        check("en")
        check("zh-CN")
        check("zh-CN")
        assertEquals(listOf("zh-CN"), written)
        assertEquals("zh-CN", store.get(LanguageSync.key("me.romeos.cc")))
    }

    @Test fun aFailedWriteIsTriedAgainNextTime() = runTest {
        check("en")
        check("zh-CN", fails = true)
        assertEquals("en", store.get(LanguageSync.key("me.romeos.cc")))
        check("zh-CN")
        assertEquals(listOf("zh-CN"), written)
    }

    @Test fun aVisitorLeavesTheSettingAlone() = runTest {
        check("en")
        check("zh-CN", guardian = false)
        assertTrue(written.isEmpty())
        assertEquals("en", store.get(LanguageSync.key("me.romeos.cc")))
    }
}
