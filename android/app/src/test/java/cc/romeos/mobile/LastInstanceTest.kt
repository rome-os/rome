package cc.romeos.mobile

import cc.romeos.mobile.auth.MemoryStore
import cc.romeos.mobile.net.CloudInstance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The Rome a cached launch opens, and what Rome Cloud's list read behind it makes of it (`follow` on iOS). */
class LastInstanceTest {
    private fun rome(id: String = "a", name: String = "Mine", origin: String = "https://a.example", status: String = "running", role: String? = "owner") =
        CloudInstance(id = id, name = name, origin = origin, status = status, role = role)

    @Test fun theRomeOpenedLastIsKeptForACachedLaunchUntilSignOut() {
        val store = MemoryStore()
        val last = LastInstance(store)
        assertNull(last.cached())
        last.id = "a"
        last.record = rome()
        assertEquals(rome(), LastInstance(store).cached())
        // Another Rome chosen since, whose open did not finish: nothing opens from the old record.
        last.id = "b"
        assertNull(last.cached())
        last.id = "a"
        last.forget()
        assertNull(last.cached())
        assertNull(last.id)
    }

    @Test fun onlyARunningRomeOfTheAccountsOwnOpensFromItsRecord() {
        val last = LastInstance(MemoryStore())
        last.id = "a"
        last.record = rome(status = "stopped")
        assertNull(last.cached())
        last.record = rome(role = "visitor")
        assertNull(last.cached())
    }

    @Test fun anUpgradeWaitIsOnlyForTheAccountsOwnRome() {
        assertEquals(rome(status = "upgrading"), LastInstance.upgrading(listOf(rome(status = "upgrading")), "a"))
        assertEquals(null, LastInstance.upgrading(listOf(rome(status = "upgrading", role = "visitor")), "a"))
        assertEquals(null, LastInstance.upgrading(listOf(rome()), "a"))
        assertEquals(rome(), LastInstance.backFromUpgrade(listOf(rome()), "a"))
        assertEquals(null, LastInstance.backFromUpgrade(listOf(rome(role = "visitor")), "a"))
        assertEquals(null, LastInstance.backFromUpgrade(listOf(rome(status = "upgrading")), "a"))
    }

}
