package cc.romeos.mobile.chat

import cc.romeos.mobile.R
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.upload
import cc.romeos.mobile.ui.TopicActions
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Which chat is open as the app goes to the background and back while a Rome opens, while a
 * preview waits for its Rome, and while a task chat or the Agent page covers the Chat: only the
 * chat the guardian sees retries its failed reads and marks what arrives read.
 */
class WorkspaceLifecycleTest {
    private val server = MockWebServer()
    // One thread, as the app's main thread runs the workspace.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    private val dir: File = Files.createTempDirectory("workspace-lifecycle").toFile()
    /** The chat list waits for it. */
    @Volatile private var holdChats: CountDownLatch? = null
    /** The main Chat's newest page waits for it. */
    @Volatile private var holdMain: CountDownLatch? = null
    @Volatile private var holdTurns: CountDownLatch? = null
    /** The main Chat's newest page cannot be read. */
    @Volatile private var mainFails = false

    @Volatile private var firstSendCode = 200
    @Volatile private var topicCode = 200
    @Volatile private var holdTopic: CountDownLatch? = null
    @Volatile private var listedChats = """{"chats":[{"id":"concierge","main":true}]}"""
    @Volatile private var approvalStatus = "pending"
    @Volatile private var taskRunning: Boolean? = null
    @Volatile private var tasksCode = 200
    @Volatile private var voiceReply = json("""{"available":false}""")
    @Volatile private var holdVoice: CountDownLatch? = null

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val chats = listedChats
                val reply = voiceReply
                val gate = holdVoice
                requests += request
                val path = request.url.encodedPath
                if (path == "/api/concierge/chats") holdChats?.await(10, TimeUnit.SECONDS)
                if (path == "/api/chat/sessions/concierge/turns") holdTurns?.await(10, TimeUnit.SECONDS)
                if (path == MAIN_PAGE) {
                    holdMain?.await(10, TimeUnit.SECONDS)
                    if (mainFails) return json("{}", 503)
                }
                return when {
                    path == "/api/voice-input" -> {
                        gate?.await(10, TimeUnit.SECONDS)
                        reply
                    }
                    path == "/api/approvals/a" -> json("""{"id":"a","status":"$approvalStatus"}""")
                    path.endsWith("/tasks") -> json("""{"groups":[]}""", tasksCode)
                    request.method == "PATCH" || request.method == "DELETE" || path.endsWith("/move-pin") -> {
                        holdTopic?.await(10, TimeUnit.SECONDS)
                        json("{}", topicCode)
                    }
                    path == "/api/concierge/chats/moved/follows-and-tasks" ->
                        json("""{"movedFollows":[{"source":"google","label":"Gmail","target":"me@example.com"}]}""")
                    // No live socket: a try to open it is all a test looks for.
                    path == "/ws/events" -> json("{}", 404)
                    path == "/api/concierge/chats" && request.method == "POST" -> json("""{"id":"new"}""")
                    path == "/api/chat/sessions/new/turns" && request.method == "POST" -> json("{}", firstSendCode)
                    path == "/api/concierge/chats" -> json(chats)
                    path.endsWith("/task-links") -> {
                        val status = if (taskRunning == true) "active" else "ended"
                        json("""{"tasks":[{"id":"t1","status":"$status"}]}""")
                    }
                    path == MAIN_PAGE && taskRunning != null -> json(
                        """{"messages":[{"id":"a1","sessionId":"concierge","role":"assistant","createdAt":"2026-01-01T00:00:00Z",
                            "content":"[{\"type\":\"task_chat\",\"chatId\":\"t1\",\"title\":\"Book a table\",\"show\":\"task\"}]"}]}""",
                    )
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") && request.method == "GET" -> json("[]")
                    path == "/api/chat/sessions" -> json(taskRunning?.let { """[{"id":"t1","running":$it}]""" } ?: "[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        holdTurns?.countDown()
        holdVoice?.countDown()
        holdChats?.countDown()
        holdMain?.countDown()
        holdTopic?.countDown()
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private companion object {
        const val MAIN_PAGE = "/api/chat/sessions/concierge/messages"
        const val MAIN_READ = "/api/chat/sessions/concierge/read"
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    private fun count(path: String) = requests.count { it.url.encodedPath == path }

    private fun cache() = TranscriptCache(File(dir, "Transcripts"), "rome", scope)

    /** The app's front state, which every workspace made here follows. */
    private val front = MutableStateFlow(true)

    private fun workspace(transcripts: TranscriptCache? = null, session: InstanceSession = session(), covered: Boolean = false): Workspace =
        Workspace("Mine", InstanceApi(session), scope, covered = covered, transcripts = transcripts, front = front)

    private fun session(held: Boolean = false) = InstanceSession("http://127.0.0.1:${server.port}", "tok", held = held, renew = { null })

    private suspend fun returnToForeground() {
        front.value = false
        scope.launch {}.join()
        front.value = true
        scope.launch {}.join()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun theVisibleListPicksUpNewTopicsWithoutEventsAndPausesInTheBackground() = runTest {
        val space = Workspace("Mine", InstanceApi(session()), backgroundScope, front = front)
        val watching = backgroundScope.launch { space.watchChatList() }
        space.chats.first { it.isNotEmpty() }
        runCurrent()
        listedChats = """{"chats":[{"id":"concierge","main":true},{"id":"trip","unread":3}]}"""
        advanceTimeBy(59_999)
        assertEquals(1, count("/api/concierge/chats"))
        advanceTimeBy(1)
        val chats = space.chats.first { it.size == 2 }
        assertEquals("trip", chats.last().id)
        assertEquals(3, chats.last().unread)
        front.value = false
        runCurrent()
        advanceTimeBy(120_001)
        assertEquals(2, count("/api/concierge/chats"))
        watching.cancelAndJoin()
        front.value = true
        space.refreshChats().join()
        runCurrent()
        val reads = count("/api/concierge/chats")
        advanceTimeBy(120_001)
        assertEquals(reads, count("/api/concierge/chats"))
        space.close()
    }

    @Test fun launchAndOverlappingRefreshesShareOneListRequest() = runBlocking {
        val space = workspace()
        val gate = CountDownLatch(1)
        holdChats = gate
        val opening = scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        val read = space.refreshChats()
        repeat(4) { assertSame(read, space.refreshChats()) }
        gate.countDown()
        opening.join()
        read.join()
        assertEquals(1, count("/api/concierge/chats"))
        space.close()
    }

    @Test fun aFailedSilentRefreshKeepsTheListAndTheNextReadUsesTheServerCounts() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"trip","unread":3}]}"""
        space.refreshChats().join()
        listedChats = "invalid"
        space.refreshChats().join()
        assertEquals(3, space.chats.value.single().unread)
        listedChats = """{"chats":[{"id":"trip","unread":0}]}"""
        space.refreshChats().join()
        assertEquals(0, space.chats.value.single().unread)
        space.close()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun readingAnUnreadChatRefreshesItsBadgeBeforeTheNextPoll() = runTest {
        val api = InstanceApi(session(), callDispatcher = StandardTestDispatcher(testScheduler))
        val space = Workspace("Mine", api, backgroundScope, front = front)
        space.live.pause()
        listedChats = """{"chats":[{"id":"trip","unread":3},{"id":"other"}]}"""
        val watching = backgroundScope.launch { space.watchChatList() }
        runCurrent()
        assertTrue(TopicList.hasUnread(space.chats.value, besides = "other"))

        listedChats = """{"chats":[{"id":"trip","unread":0},{"id":"other"}]}"""
        space.open("trip")
        runCurrent()
        assertEquals(0, space.chats.value.first().unread)
        space.open("other")
        runCurrent()
        assertFalse(TopicList.hasUnread(space.chats.value, besides = "other"))
        val list = "/api/concierge/chats"
        val mark = "/api/chat/sessions/trip/read"
        assertEquals(listOf(list, mark, list), requests.map { it.url.encodedPath }.filter { it == list || it == mark })
        watching.cancelAndJoin()
        space.close()
    }

    @Test fun aReadMarkDuringAPollKeepsTheNewerServerCount() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"trip","unread":3}]}"""
        space.refreshChats().join()
        val gate = CountDownLatch(1)
        holdChats = gate
        space.refreshChats()
        waitFor { count("/api/concierge/chats") == 2 }
        // As on the main thread, publish the current chat before its visibility collector runs.
        scope.launch { space.open("trip") }.join()
        waitFor { count("/api/chat/sessions/trip/read") > 0 }
        listedChats = """{"chats":[{"id":"trip","unread":1}]}"""
        gate.countDown()
        waitFor { space.chats.value.single().unread == 1 }
        assertEquals(3, count("/api/concierge/chats"))
        space.close()
    }

    @Test fun searchNeverMovesTopicsBetweenDrawerListsOrRecreatesADeletedRow() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"concierge","main":true},{"id":"active"},{"id":"archived","archived":true}]}"""
        space.load()
        val active = space.chats.value
        val archived = space.archived.value
        for (id in listOf("active", "archived", "deleted")) {
            space.openSearch()
            val old = ChatSession(id, kind = "topic", archivedAt = if (id == "archived") null else "2026-12-01T00:00:00Z")
            space.openSearchHit(old)
            assertEquals(id, space.current.value?.sessionId)
            assertNull(space.search.value)
            assertEquals(active, space.chats.value)
            assertEquals(archived, space.archived.value)
        }
        space.close()
    }

    @Test fun searchAndItsTaskKeepTheCoveredChatUnreadUntilItOpens() = runBlocking {
        val space = workspace()
        holdMain = CountDownLatch(1)
        space.load()
        waitFor { count(MAIN_PAGE) == 1 }
        space.openSearch()
        val search = space.search.value!!
        listedChats = """{"chats":[{"id":"concierge","main":true,"unread":2}]}"""
        space.refreshChats().join()
        holdMain!!.countDown()
        waitFor { space.current.value!!.state.value.loaded }
        space.openSearchHit(ChatSession("task", kind = "task"))
        assertEquals("task", space.task.value?.sessionId)
        space.back()
        assertSame(search, space.search.value)
        assertNull(space.task.value)
        assertEquals(2, space.chats.value.single().unread)
        assertEquals(0, count(MAIN_READ))
        space.openSearchHit(ChatSession("concierge", kind = "main"))
        assertNull(space.search.value)
        waitFor { count(MAIN_READ) > 0 }
        space.close()
    }

    @Test fun oneRefreshMovesTheOpenChatBetweenActiveAndArchived() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"trip"}]}"""
        space.refreshChats().join()
        space.open("trip")
        listedChats = """{"chats":[{"id":"trip","archived":true}]}"""
        space.refreshChats().join()
        assertTrue(space.chats.value.isEmpty())
        assertEquals("trip", space.archived.value.single().id)
        assertEquals("trip", space.current.value?.sessionId)
        listedChats = """{"chats":[{"id":"trip"}]}"""
        space.refreshChats().join()
        assertEquals("trip", space.chats.value.single().id)
        assertTrue(space.archived.value.isEmpty())
        assertEquals(3, count("/api/concierge/chats"))
        space.close()
    }

    @Test fun foregroundRefreshesTheVisibleChatEvenWithoutASocketConfirmation() = runBlocking {
        val space = workspace()
        scope.launch { space.load() }.join()
        waitFor { count(MAIN_READ) > 0 && count("/api/chat/sessions") > 0 }
        val pages = count(MAIN_PAGE)
        val sessions = count("/api/chat/sessions")
        returnToForeground()
        waitFor { count(MAIN_PAGE) > pages }
        delay(500) // Session reads wait 300 ms for a burst of changes to settle.
        assertEquals(sessions, count("/api/chat/sessions"))
        space.close()
    }

    @Test fun foregroundRefreshesOnlyTheVisibleAgentTabWithoutASocket() = runBlocking {
        val space = workspace()
        val tasks = "/api/chats/concierge/tasks"
        val outputs = "/api/chat/sessions/concierge/outputs"
        scope.launch {
            space.load()
            space.openAgentPage(AgentTab.Tasks)
        }.join()
        waitFor { space.tasks.value?.state?.value?.loaded == true && space.outputs.value?.state?.value?.loaded == true }
        returnToForeground()
        waitFor { count(tasks) == 2 }
        assertEquals(1, count(outputs))
        scope.launch { space.openAgentPage(AgentTab.Outputs) }.join()
        waitFor { count(outputs) == 2 }
        returnToForeground()
        waitFor { count(outputs) == 3 }
        assertEquals(2, count(tasks))
        space.close()
    }

    @Test fun taskLinksAndCardsCatchUpOnReturnEvenWithoutASocket() = runBlocking {
        taskRunning = true
        val space = workspace()
        scope.launch {
            space.load()
            space.taskLinks.value!!.watch(setOf("t1"))
        }.join()
        val links = space.taskLinks.value!!
        waitFor { space.current.value?.state?.value?.rows?.any { it is Row.TaskCard } == true }
        waitFor { links.info.value["t1"]?.status == "active" && space.sessions.value["t1"]?.running == true }
        front.value = false
        scope.launch {}.join()
        taskRunning = false
        front.value = true
        waitFor { links.info.value["t1"]?.status == "ended" && space.sessions.value["t1"]?.running == false }
        space.close()
    }

    @Test fun tasksShownAfterReturningToChatRefreshWithoutAnotherForeground() = runBlocking {
        val space = workspace()
        scope.launch { space.load() }.join()
        waitFor { space.tasks.value?.state?.value?.loaded == true && count(MAIN_READ) > 0 }
        val pages = count(MAIN_PAGE)
        returnToForeground()
        waitFor { count(MAIN_PAGE) > pages }
        assertEquals(1, count("/api/chats/concierge/tasks"))
        scope.launch { space.openAgentPage(AgentTab.Tasks) }.join()
        waitFor { count("/api/chats/concierge/tasks") == 2 }
        space.close()
    }

    @Test fun aVisiblePendingApprovalRechecksItsOwnRecordOnReturnWithoutASocket() = runBlocking {
        val space = workspace()
        scope.launch { space.load() }.join()
        waitFor { count(MAIN_READ) > 0 }
        val approval = space.current.value!!.approval("a")
        val watch = scope.launch { approval.watch(null) }
        waitFor { approval.view.value.status == ApprovalStatus.Pending }
        front.value = false
        scope.launch {}.join()
        approvalStatus = "rejected"
        front.value = true
        waitFor { approval.view.value.status == ApprovalStatus.Rejected }
        watch.cancelAndJoin()
        space.close()
    }

    @Test fun aBackgroundUpgradeRefreshesHiddenStoresOnTheNextForegroundOnly() = runBlocking {
        val space = workspace()
        val tasks = "/api/chats/concierge/tasks"
        scope.launch { space.load() }.join()
        waitFor { space.tasks.value?.state?.value?.loaded == true }
        front.value = false
        scope.launch { space.restarted() }.join()
        assertEquals(1, count(tasks))
        front.value = true
        waitFor { count(tasks) == 2 }
        val pages = count(MAIN_PAGE)
        returnToForeground()
        waitFor { count(MAIN_PAGE) > pages }
        assertEquals(2, count(tasks))
        space.close()
    }

    @Test fun aReadWaitingForTurnsAcrossForegroundQueuesAFreshPageWithoutASocket() = runBlocking {
        val space = workspace()
        holdTurns = CountDownLatch(1)
        scope.launch { space.load() }.join()
        val chat = "/api/chat/sessions/concierge"
        waitFor { count(MAIN_PAGE) == 1 && count("$chat/turns") == 1 && count(chat) > 0 }
        val opens = count(chat)
        returnToForeground()
        waitFor { count(chat) > opens }
        holdTurns!!.countDown()
        waitFor { count(MAIN_PAGE) == 2 }
        space.close()
    }

    @Test fun reconnectRefreshesVoiceAfterAnOlderSuccessfulRead() = runBlocking {
        val space = workspace()
        val first = CountDownLatch(1)
        holdVoice = first
        voiceReply = json("""{"available":false}""")
        scope.launch { space.load() }.join()
        waitFor { count("/api/voice-input") == 1 }
        voiceReply = json("""{"available":true}""")
        repeat(2) { returnToForeground() }
        assertEquals(1, count("/api/voice-input"))
        first.countDown()
        waitFor { space.voiceInput.value }
        assertEquals(2, count("/api/voice-input"))
        space.close()
    }

    @Test fun foregroundRecoversVoiceAfterAnOfflineLaunchAndOnlyAnExplicitFalseHidesIt() = runBlocking {
        val space = workspace()
        voiceReply = json("{}", 503)
        scope.launch { space.load() }.join()
        waitFor { count("/api/voice-input") == 1 }
        assertFalse(space.voiceInput.value)
        front.value = false
        scope.launch {}.join()
        voiceReply = json("""{"available":true}""")
        front.value = true
        waitFor { space.voiceInput.value }

        // One reconnect arrives during a failed read. Its retry waits for that read to finish.
        val first = CountDownLatch(1)
        holdVoice = first
        voiceReply = json("{}")
        returnToForeground()
        waitFor { count("/api/voice-input") == 3 }
        returnToForeground()
        assertEquals(3, count("/api/voice-input"))
        val second = CountDownLatch(1)
        holdVoice = second
        voiceReply = json("""{"available":false}""")
        first.countDown()
        waitFor { count("/api/voice-input") == 4 }
        assertTrue(space.voiceInput.value)
        second.countDown()
        waitFor { !space.voiceInput.value }
        space.close()
    }

    @Test fun rejectedTopicActionsLeaveTheDrawerAloneUntilAnExplicitRetry() = runBlocking {
        val space = workspace()
        topicCode = 503
        listedChats = """{"chats":[{"id":"trip"},{"id":"old","archived":true}]}"""
        space.refreshChats().join()
        val chats = space.chats.value
        val archived = space.archived.value
        val failures = Channel<Int>(Channel.UNLIMITED)
        val actions = TopicActions(space, this) { failures.trySend(it) }
        suspend fun failure() = withTimeout(5_000) { failures.receive() }
        val trip = chats.single()
        actions.pin(trip)
        assertEquals(R.string.pin_failed, failure())
        actions.pin(trip.copy(pinnedAt = "2026-12-18T12:00:00Z"))
        assertEquals(R.string.unpin_failed, failure())
        actions.archive(trip)
        assertEquals(R.string.archive_failed, failure())
        actions.restore(archived.single())
        assertEquals(R.string.unarchive_failed, failure())
        actions.delete(trip)
        withTimeout(5_000) { while (actions.asking == null) delay(10) }
        assertTrue(actions.asking is TopicActions.Ask.Delete)
        assertFalse(actions.enabled)
        assertEquals(0, count("/api/chat/sessions/trip"))
        actions.confirm { space.deleteTopic(trip.id, stoppingWork = true) }
        assertEquals(R.string.delete_chat_failed, failure())
        assertTrue(actions.enabled)

        assertEquals(chats, space.chats.value)
        assertEquals(archived, space.archived.value)
        assertEquals(2, count("/api/chat/sessions/trip/pin"))
        assertEquals(1, count("/api/chat/sessions/trip/archive"))
        assertEquals(1, count("/api/chat/sessions/old/archive"))
        assertEquals(1, count("/api/chat/sessions/trip"))

        topicCode = 200
        listedChats = """{"chats":[{"id":"old"},{"id":"trip"}]}"""
        assertTrue(space.restoreTopic("old", movingFollowsBack = false))
        assertEquals(2, count("/api/chat/sessions/old/archive"))
        assertTrue(space.archived.value.isEmpty())
    }

    @Test fun aRenameSendsOnlyTheNameAndARefusedOneKeepsTheOldName() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"trip","name":"Trip"}]}"""
        space.refreshChats().join()
        val failures = Channel<Int>(Channel.UNLIMITED)
        val actions = TopicActions(space, this) { failures.trySend(it) }
        fun rename() {
            actions.rename(space.chats.value.single())
            assertTrue(actions.asking is TopicActions.Ask.Rename)
            actions.confirm { space.renameTopic("trip", "Kyoto trip") }
        }
        topicCode = 409
        rename()
        assertEquals(R.string.rename_failed, withTimeout(5_000) { failures.receive() })
        assertEquals("Trip", space.chats.value.single().name)

        topicCode = 200
        listedChats = """{"chats":[{"id":"trip","name":"Kyoto trip"}]}"""
        rename()
        withTimeout(5_000) { while (space.chats.value.single().name != "Kyoto trip") delay(10) }
        val sent = requests.last { it.url.encodedPath == "/api/concierge/chats/trip/settings" }
        assertEquals("PATCH", sent.method)
        assertEquals("""{"name":"Kyoto trip"}""", sent.body?.utf8())
    }

    @Test fun pendingPinDisablesOtherWritesUntilSuccessOrFailure() = runBlocking {
        val space = workspace()
        val failures = mutableListOf<Int>()
        val actions = TopicActions(space, this) { failures.add(it) }
        for ((index, code) in listOf(503, 200).withIndex()) {
            topicCode = code
            val gate = CountDownLatch(1)
            holdTopic = gate
            actions.pin(ConciergeChat("trip"))
            withTimeout(5_000) { while (count("/api/chat/sessions/trip/pin") != index + 1) delay(10) }
            assertFalse(actions.enabled)
            actions.archive(ConciergeChat("other"))
            gate.countDown()
            withTimeout(5_000) { while (!actions.enabled) delay(10) }
            assertEquals(0, count("/api/concierge/chats/other/follows-and-tasks"))
            assertEquals(0, count("/api/chat/sessions/other/archive"))
        }
        assertEquals(listOf(R.string.pin_failed), failures)
    }

    @Test fun aPinMoveShowsAtOnceAndGoesBackWhenRefused() = runBlocking {
        val space = workspace()
        fun pins(vararg ids: String) = ids.joinToString(",", """{"chats":[""", "]}") { """{"id":"$it","pinnedAt":"2026-12-18T12:00:00Z"}""" }
        fun order() = space.chats.value.map { it.id }
        listedChats = pins("a", "b", "c")
        space.refreshChats().join()
        for (code in listOf(503, 200)) {
            topicCode = code
            val gate = CountDownLatch(1)
            holdTopic = gate
            val sent = count("/api/concierge/chats/c/move-pin")
            val move = async { space.movePin("c", after = null) }
            withTimeout(5_000) { while (count("/api/concierge/chats/c/move-pin") == sent) delay(10) }
            assertEquals(listOf("c", "a", "b"), order())
            // The server's order from before the move does not undo it.
            space.refreshChats().join()
            assertEquals(listOf("c", "a", "b"), order())
            if (code == 200) listedChats = pins("c", "a", "b")
            gate.countDown()
            assertEquals(code == 200, move.await())
            assertEquals(if (code == 200) listOf("c", "a", "b") else listOf("a", "b", "c"), order())
        }
        space.close()
    }

    @Test fun pinMovesRefusedTogetherGoBackToTheServersOrder() = runBlocking {
        val space = workspace()
        listedChats = "abc".toList().joinToString(",", """{"chats":[""", "]}") { """{"id":"$it","pinnedAt":"2026-12-18T12:00:00Z"}""" }
        space.refreshChats().join()
        topicCode = 503
        val gate = CountDownLatch(1)
        holdTopic = gate
        val first = async { space.movePin("c", after = null) }
        withTimeout(5_000) { while (count("/api/concierge/chats/c/move-pin") == 0) delay(10) }
        val second = async { space.movePin("c", after = "a") }
        withTimeout(5_000) { while (space.chats.value.map { it.id } != listOf("a", "c", "b")) delay(10) }
        // The read after the moves gives no order either.
        listedChats = "not a list"
        gate.countDown()
        assertFalse(first.await())
        assertFalse(second.await())
        assertEquals(listOf("a", "b", "c"), space.chats.value.map { it.id })
        space.close()
    }

    @Test fun aChatPinnedDuringARefusedMoveStaysOnTop() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"a","pinnedAt":"2026-12-18T12:00:00Z"},{"id":"b","pinnedAt":"2026-12-18T11:00:00Z"},{"id":"c"}]}"""
        space.refreshChats().join()
        val gate = CountDownLatch(1)
        holdTopic = gate
        topicCode = 503
        val move = async { space.movePin("b", after = null) }
        withTimeout(5_000) { while (count("/api/concierge/chats/b/move-pin") == 0) delay(10) }
        holdTopic = null
        topicCode = 200
        assertTrue(space.pinTopic("c", pinned = true))
        listedChats = "not a list"
        topicCode = 503
        gate.countDown()
        assertFalse(move.await())
        assertEquals(listOf("c", "a", "b"), space.chats.value.map { it.id })
        space.close()
    }

    @Test fun aReadDuringAPinMoveShowsAllButItsPinOrder() = runBlocking {
        val space = workspace()
        val pins = """{"id":"a","pinnedAt":"2026-12-18T12:00:00Z"},{"id":"b","pinnedAt":"2026-12-18T11:00:00Z"}"""
        listedChats = """{"chats":[$pins]}"""
        space.refreshChats().join()
        val gate = CountDownLatch(1)
        holdTopic = gate
        val move = async { space.movePin("b", after = null) }
        withTimeout(5_000) { while (count("/api/concierge/chats/b/move-pin") == 0) delay(10) }
        listedChats = """{"chats":[$pins,{"id":"restored"}]}"""
        space.refreshChats().join()
        assertEquals(listOf("b", "a", "restored"), space.chats.value.map { it.id })
        gate.countDown()
        assertTrue(move.await())
        space.close()
    }

    @Test fun unarchiveFinishesAfterLeavingTheBarForTheAgentPage() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"old","archived":true}]}"""
        space.refreshChats().join()
        val id = space.archived.value.single().id
        space.open(id)
        val actions = TopicActions(space, this) { error("Unexpected drawer failure") }
        val gate = CountDownLatch(1)
        holdTopic = gate
        val bar = launch {
            actions.restoreFromBar(id) { error("Unarchive failed") }
            awaitCancellation()
        }
        withTimeout(5_000) { while (count("/api/chat/sessions/old/archive") == 0) delay(10) }
        space.openAgentPage(AgentTab.Tasks)
        bar.cancelAndJoin()
        assertFalse(actions.enabled)
        listedChats = """{"chats":[{"id":"old"}]}"""
        gate.countDown()
        withTimeout(5_000) { while (!actions.enabled || space.chats.value.none { it.id == id }) delay(10) }
        space.closeAgentPage()
        assertTrue(space.archived.value.isEmpty())
        assertEquals(1, count("/api/chat/sessions/old/archive"))
    }

    @Test fun unarchiveFromTheBarAsksAboutTheFollowsTheArchiveMoved() = runBlocking {
        val space = workspace()
        listedChats = """{"chats":[{"id":"moved","name":"Trip","archived":true}]}"""
        space.refreshChats().join()
        val actions = TopicActions(space, this) { error("Unexpected drawer failure") }
        actions.restoreFromBar("moved") { error("Unarchive failed") }
        withTimeout(5_000) { while (actions.asking == null) delay(10) }
        val ask = actions.asking as TopicActions.Ask.Restore
        assertEquals("Trip", ask.chat.name)
        assertEquals("Gmail · me@example.com", ask.moved.single().name)
        assertEquals(0, count("/api/chat/sessions/moved/archive"))
        space.close()
    }

    @Test fun openingTheAgentPageRetriesFailedTasksOnce() {
        val space = workspace()
        tasksCode = 503
        space.open("concierge")
        waitFor { space.tasks.value?.state?.value?.failed == true }
        tasksCode = 200
        space.openAgentPage(AgentTab.Tasks)
        waitFor { space.tasks.value?.state?.value?.loaded == true }
        assertEquals(2, count("/api/chats/concierge/tasks"))
    }

    @Test fun anOutgoingTaskCannotOverwriteItsAttachmentOnlyDraft() = runBlocking {
        val drafts = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))
        val space = Workspace("Mine", InstanceApi(session()), scope, drafts = drafts)
        space.openTask("task-1")
        val task = space.task.value!!
        val file = drafts.workingFile()!!.apply { writeText("notes") }
        task.composer.open()
        waitFor { task.composer.ready }
        task.composer.files.picked = listOf(PickedFile(OutgoingFile("a.txt", "text/plain", file), ""))
        space.back()
        // The outgoing composer is still in the exit animation.
        task.composer.open()
        task.composer.files.picked = emptyList()
        drafts.flush()
        assertFalse(file.exists())
        space.openTask("task-1")
        val reopened = drafts.live(space.task.value!!.sessionId)!!
        assertEquals("notes", reopened.files.single().file.content.readText())
        space.close()
    }

    @Test fun switchingRomesCancelsTheReadButKeepsTheCompletedAttachment() = runBlocking {
        fun drafts() = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))
        val original = drafts()
        val space = Workspace("Mine", InstanceApi(session()), scope, drafts = original)
        space.open("concierge")
        val editor = space.current.value!!.composer
        editor.open()
        waitFor { editor.ready }
        val file = original.workingFile()!!.apply { writeText("saved") }
        editor.files.picked = listOf(PickedFile(OutgoingFile("notes.txt", "text/plain", file), ""))
        val started = CompletableDeferred<Unit>()
        val read = editor.pick(listOf("slow"), photos = false) {
            started.complete(Unit)
            kotlinx.coroutines.awaitCancellation()
        }!!
        withTimeout(5_000) { started.await() }
        space.close()
        withTimeout(5_000) { read.join() }
        assertTrue(read.isCancelled)
        val restored = drafts().open("concierge")!!
        assertEquals("saved", restored.files.single().file.content.readText())
        assertFalse(file.exists())
    }

    private fun leaveWhileCreatingChat(code: Int): DraftStore {
        firstSendCode = code
        val drafts = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))
        val workspace = Workspace("Mine", InstanceApi(session()), scope, drafts = drafts)
        val gate = CountDownLatch(1)
        holdChats = gate
        workspace.newChat()
        val photo = PickedFile(dir.upload("a.jpg", "image/jpeg", byteArrayOf(1)), "content://media/1")
        workspace.current.value!!.send("first", listOf(photo))
        waitFor { requests.any { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" } }
        workspace.open("concierge")
        gate.countDown()
        waitFor { requests.any { it.method == "POST" && it.url.encodedPath == "/api/chat/sessions/new/turns" } }
        assertEquals("concierge", workspace.current.value?.sessionId)
        return drafts
    }

    @Test fun theFirstSendThatFailedAfterLeavingReturnsInTheNewChat() = runBlocking {
        val drafts = leaveWhileCreatingChat(503)
        withTimeout(5_000) { while (drafts.unsent("new", emptySet()) == null) delay(20) }
        val draft = drafts.open("new")!!
        assertEquals("first", draft.text)
        assertEquals("a.jpg", draft.files.single().file.name)
        assertNull(drafts.open(Workspace.NEW_CHAT))
    }

    @Test fun theFirstSendThatSucceededAfterLeavingClearsBothDrafts() = runBlocking {
        val drafts = leaveWhileCreatingChat(200)
        drafts.flush()
        waitFor { !File(dir, "Drafts/rome/new").exists() }
        assertNull(drafts.open(Workspace.NEW_CHAT))
        assertNull(drafts.open("new"))
    }

    @Test fun madeInTheBackgroundAndBackBeforeItShowsItGoesLive() = runBlocking {
        mainFails = true
        holdChats = CountDownLatch(1)
        front.value = false
        val space = workspace()
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        // Back in front while the chat list is read.
        front.value = true
        holdChats!!.countDown()
        // The live socket opens, and the main Chat, seen, tries its failed read again.
        waitFor { count("/ws/events") > 0 }
        waitFor { count(MAIN_PAGE) >= 2 }
        space.close()
    }

    @Test fun madeInFrontAndLeftWhileItOpensItMarksNothingRead() = runBlocking {
        holdChats = CountDownLatch(1)
        val space = workspace()
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        front.value = false
        holdChats!!.countDown()
        waitFor { count(MAIN_PAGE) == 1 }
        delay(1_000)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // Back in front: the chat opens and is read.
        front.value = true
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        space.close()
    }

    @Test fun madeInFrontAndLeftWhileItOpensItTriesNoFailedReadAgain() = runBlocking {
        mainFails = true
        holdChats = CountDownLatch(1)
        val space = workspace()
        scope.launch { space.load() }
        waitFor { count("/api/concierge/chats") == 1 }
        front.value = false
        holdChats!!.countDown()
        waitFor { count(MAIN_PAGE) == 1 }
        delay(2_500)
        assertEquals(1, count(MAIN_PAGE))
        space.close()
    }

    @Test fun aPreviewWhoseRestoreOutlastsTheAppsStartStillGoesLive() = runBlocking {
        cache().apply {
            keepLaunch(TranscriptCache.Launch(listOf(ConciergeChat("concierge", main = true)), voiceInput = false, agentName = "Hex"))
            save("concierge", listOf(ChatMessage("k1", "concierge", "t1", "assistant", """[{"type":"text","content":"kept"}]""", "2026-12-17T10:00:00Z")))
        }.close()
        TranscriptCache.settle()
        mainFails = true
        front.value = false
        val space = workspace(transcripts = cache())
        // The app comes to the front while the kept chats are still read from disk.
        val disk = TranscriptCache.holdDisk()
        val restored = scope.launch {
            val main = space.restore()!!
            space.open(main)
            space.current.value!!.cachedShown()
            // The open picked it: the chats are read, as `start` does.
            runCatching { space.load() }
        }
        front.value = true
        disk.countDown()
        restored.join()
        waitFor { count("/ws/events") > 0 }
        waitFor { count(MAIN_PAGE) >= 2 }
        waitFor { space.current.value!!.state.value.loadError == LoadError.Failed }
        space.close()
    }

    @Test fun aTaskAndTheAgentPageOpenedAndClosedOverAPreviewLeaveTheChatOpenOnceTheRomeOpens() = runBlocking {
        val session = session(held = true)
        val space = workspace(session = session, covered = true)
        space.open("concierge")
        // While the preview shows: a task card opens and closes, the Agent page too.
        space.openTask("task-1")
        space.openAgentPage(AgentTab.Tasks)
        space.back()
        space.closeAgentPage()
        delay(300)
        assertTrue(requests.isEmpty())
        // The open picks this Rome and the cover lifts: the Chat on top opens, reads and is read.
        session.open("tok")
        space.cover(false)
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        space.close()
    }

    @Test fun aReadThatLandsBehindATaskMarksTheChatUnderItNothing() = runBlocking {
        holdMain = CountDownLatch(1)
        val space = workspace()
        space.load()
        waitFor { count(MAIN_PAGE) == 1 }
        // A task card opens its task chat over the Chat while the Chat's read is still out.
        space.openTask("task-1")
        holdMain!!.countDown()
        waitFor { space.current.value!!.state.value.loaded }
        delay(800)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // Away and back: the task stays on top; the Chat under it may read, but marks nothing.
        front.value = false
        front.value = true
        delay(800)
        assertFalse(requests.any { it.url.encodedPath == MAIN_READ })
        // The task closes: the Chat shows, opens and reads.
        space.back()
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        assertTrue(count(MAIN_PAGE) >= 2)
        space.close()
    }

    @Test fun theAgentPageOverTheChatKeepsItClosedUntilItCloses() = runBlocking {
        val space = workspace()
        space.load()
        waitFor { requests.any { it.url.encodedPath == MAIN_READ } }
        val reads = count(MAIN_READ)
        space.openAgentPage(AgentTab.Outputs)
        // A reply that arrives while the page shows is not read.
        space.current.value!!.refresh()
        waitFor { count(MAIN_PAGE) >= 2 }
        delay(500)
        assertEquals(reads, count(MAIN_READ))
        space.closeAgentPage()
        waitFor { count(MAIN_READ) > reads }
        space.close()
    }
}
