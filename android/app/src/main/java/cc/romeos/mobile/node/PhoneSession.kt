package cc.romeos.mobile.node

import androidx.annotation.MainThread
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * The one place that starts and stops what this phone's connections run. `serve` runs for one
 * `T` (who is signed in and which Rome is open) at a time, until another or none is followed, and
 * everything it started ends with it. The next one waits until the last one's requests are over,
 * so nothing of it lands late.
 */
@MainThread
class PhoneSession<T : Any>(private val scope: CoroutineScope, private val serve: suspend (T) -> Unit) {
    private val turn = Mutex()
    private var current: T? = null
    private var running: Job? = null

    fun follow(next: T?) {
        if (next == current) return
        current = next
        running?.cancel()
        running = next?.let { scope.launch { turn.withLock { serve(it) } } }
    }

    /** Stops, then runs `farewell` once nothing of it is left. */
    fun end(farewell: suspend () -> Unit): Job {
        follow(null)
        return scope.launch { turn.withLock { farewell() } }
    }
}
