package cc.romeos.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LoadStateTest {
    @Test fun theBarFollowsTheErrorAndARetryKeepsItUpUntilItEnds() {
        assertNull(LoadBar.of(ChatState()))
        assertEquals(LoadBar.Offline, LoadBar.of(ChatState(loadError = LoadError.Offline)))
        assertEquals(LoadBar.Failed(busy = false), LoadBar.of(ChatState(loadError = LoadError.Failed)))
        assertEquals(LoadBar.Failed(busy = true), LoadBar.of(ChatState(loadError = LoadError.Failed, retrying = true)))
        // A retry that worked keeps its spinner until its hold ends.
        assertEquals(LoadBar.Failed(busy = true), LoadBar.of(ChatState(retrying = true)))
        // A retry that met no network says so at once.
        assertEquals(LoadBar.Offline, LoadBar.of(ChatState(loadError = LoadError.Offline, retrying = true)))
    }
}
