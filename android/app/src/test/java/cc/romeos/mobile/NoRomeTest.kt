package cc.romeos.mobile

import cc.romeos.mobile.Phase.NoRome.Wait
import cc.romeos.mobile.net.CloudInstance
import org.junit.Assert.assertEquals
import org.junit.Test

/** What the page shows when Rome Cloud lists no running Rome. */
class NoRomeTest {
    private fun rome(id: String, status: String, role: String? = null) =
        CloudInstance(id = id, name = id, origin = "https://$id.example", status = status, role = role)

    private fun wait(vararg instances: CloudInstance, last: String? = null) = Phase.NoRome.of(instances.toList(), last).wait

    @Test fun aNewAccountWaitsOnItsRomeBeingSetUp() {
        assertEquals(Wait.SettingUp, wait(rome("a", "provisioning")))
        assertEquals(Wait.SettingUp, wait(rome("a", "starting")))
    }

    @Test fun aFailedSetupSaysSo() {
        assertEquals(Wait.SetupFailed, wait(rome("a", "failed")))
    }

    @Test fun anyOtherStateIsStopped() {
        for (status in listOf("stopped", "stopping", "upgrading", "unhealthy")) assertEquals(status, Wait.Stopped, wait(rome("a", status)))
    }

    @Test fun noRomeAtAll() {
        assertEquals(Wait.None, wait())
    }

    @Test fun theRomeOpenedLastDecidesThenTheOwnersFirst() {
        assertEquals(Wait.Stopped, wait(rome("a", "provisioning"), rome("b", "stopped"), last = "b"))
        assertEquals(Wait.SettingUp, wait(rome("v", "stopped", role = "visitor"), rome("a", "provisioning")))
    }
}
