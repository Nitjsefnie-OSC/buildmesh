package dev.buildmesh.remote

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class RelayControllerTest {
    private class FakeBackend : RelayBackend {
        val asked = mutableListOf<Long>()
        val sent = mutableListOf<Pair<String, List<RelayTarget>>>()
        val read = mutableListOf<Pair<Long, Long?>>()
        val answered = mutableListOf<Boolean>()
        var readFailure: Exception? = null
        var rollupFailure: Exception? = null
        var rollups = 0
        var unreadReads = 0
        var pages = ArrayDeque<RelayStreamPage>()
        var hold: CompletableDeferred<Unit>? = null
        var failure: Exception? = null
        var rollup = FleetRollup(1_000, emptyList(), emptyList(), emptyList())
        var cursors = emptyMap<Long, Long>()
        var outcome = RoomSendOutcome(emptyList(), null)
        var task: JsonObject? = null
        var stopsOnCancel = true
        var cancelRefusal: Exception? = null
        var finishesFirst = false

        override suspend fun relayStream(after: Long): RelayStreamPage {
            asked += after
            hold?.await()
            failure?.let { throw it }
            return pages.removeFirstOrNull() ?: RelayStreamPage(emptyList(), after)
        }
        override suspend fun relayRollup(): FleetRollup { rollups += 1; (rollupFailure ?: failure)?.let { throw it }; return rollup }
        override suspend fun channelCursors(): Map<Long, Long> { unreadReads += 1; return cursors }
        override suspend fun markRead(readAt: Long, meshId: Long?) { read += readAt to meshId; readFailure?.let { throw it } }
        override suspend fun sendRelay(text: String, targets: List<RelayTarget>): RoomSendOutcome {
            sent += text to targets
            hold?.await()
            return outcome
        }
        override suspend fun companionTask() = task
        override suspend fun cancelCompanion(id: String) {
            if (finishesFirst) task = task(4, "completed")
            cancelRefusal?.let { throw it }
            task = if (stopsOnCancel) null else task(3, "cancelling")
        }
        override suspend fun respondCompanion(id: String, revision: Long, approved: Boolean) { answered += approved; task = null }
    }

    private class MemoryPreferences : RelayPreferences {
        val saved = mutableMapOf<String, String>()
        override fun relayPreference(key: String) = saved[key].orEmpty()
        override fun saveRelayPreference(key: String, value: String) { saved[key] = value }
    }

    private val scheduler = TestCoroutineScheduler()
    private val scope = CoroutineScope(StandardTestDispatcher(scheduler) + SupervisorJob())
    private val backend = FakeBackend()
    private val preferences = MemoryPreferences()
    private var rejected = 0
    private val relay = RelayController(scope, { backend }, preferences, { rejected += 1 }, clock = { 5_000 })
    private val world = RoutingWorld(listOf(RoutingMesh(1, "api")), listOf(RoutingNode(10, 1, "one"), RoutingNode(11, 1, "two")))
    private val noCommand: (RelayCommand) -> String = { error("No command expected") }

    @After fun stop() = scope.cancel()

    private fun settle() = scheduler.advanceUntilIdle()
    private fun ids() = relay.state.value.messages.map { it.message.id }
    private fun send(text: String, cancelRunning: Boolean = false) {
        relay.editDraft(text)
        relay.send(world, cancelRunning, noCommand)
        settle()
    }

    @Test fun aCatchUpAsksOnlyForRowsAfterTheLastSequence() {
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 100), relayEntry("b", 2, 200)), 2)
        relay.load(); settle()
        backend.pages += RelayStreamPage(listOf(relayEntry("c", 5, 300)), 5)
        relay.onEvent(FeedEvent.RelayUpdated(5)); settle()
        assertEquals(listOf(0L, 2L), backend.asked)
        assertEquals(listOf("a", "b", "c"), ids())
        relay.onEvent(FeedEvent.RelayUpdated(5)); settle()
        assertEquals(2, backend.asked.size)
    }

    @Test fun aRowThatArrivesDuringAReadIsReadAfterwards() {
        val hold = CompletableDeferred<Unit>()
        backend.hold = hold
        relay.load(); settle()
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 100)), 1)
        backend.pages += RelayStreamPage(listOf(relayEntry("b", 2, 200)), 2)
        relay.onEvent(FeedEvent.RelayUpdated(2))
        relay.onEvent(FeedEvent.RelayUpdated(2))
        hold.complete(Unit); settle()
        assertEquals(listOf(0L, 1L), backend.asked)
        assertEquals(listOf("a", "b"), ids())
    }

    @Test fun aBurstOfChangesReadsTheRollupOnce() {
        repeat(25) { relay.onEvent(FeedEvent.RelayRollupUpdated) }
        settle()
        assertEquals(1, backend.rollups)
    }

    @Test fun anOlderRollupNeverReplacesANewerOne() {
        relay.load(); settle()
        backend.rollup = FleetRollup(900, listOf(card(10)), emptyList(), emptyList())
        relay.load(); settle()
        assertEquals(0, relay.state.value.needsYou)
        assertEquals(1_500L, relay.state.value.desktopNow(5_500))
    }

    @Test fun aResyncDropsWhatThePhoneHeldAndReadsAgain() {
        backend.pages += RelayStreamPage(listOf(relayEntry("gone", 7, 100)), 7)
        relay.load(); settle()
        backend.pages += RelayStreamPage(listOf(relayEntry("kept", 9, 200)), 9)
        relay.onEvent(FeedEvent.Resync); settle()
        assertEquals(listOf("kept"), ids())
        assertEquals(listOf(0L, 0L), backend.asked)
    }

    @Test fun aReconnectOrRefreshForgetsRowsTheDesktopDeleted() {
        backend.pages += RelayStreamPage(listOf(relayEntry("deleted", 7, 100), relayEntry("kept", 8, 200)), 8)
        relay.load(); settle()
        backend.pages += RelayStreamPage(listOf(relayEntry("kept", 8, 200)), 8)
        relay.load()
        assertEquals(listOf("deleted", "kept"), ids())
        settle()
        assertEquals(listOf("kept"), ids())
        assertEquals(listOf(0L, 0L), backend.asked)
    }

    @Test fun aDesktopWhoseSequenceWentBackIsReadFromTheStart() {
        backend.pages += RelayStreamPage(listOf(relayEntry("old", 90, 100)), 90)
        relay.load(); settle()
        backend.pages += RelayStreamPage(emptyList(), 2)
        backend.pages += RelayStreamPage(listOf(relayEntry("new", 2, 200)), 2)
        relay.onEvent(FeedEvent.RelayUpdated(91)); settle()
        assertEquals(listOf("new"), ids())
        assertEquals(2L, relay.state.value.latestSeq)
        assertEquals(listOf(0L, 90L, 0L), backend.asked)
    }

    @Test fun aResyncDuringAReadIsReadAgainFromTheStart() {
        val hold = CompletableDeferred<Unit>()
        backend.hold = hold
        relay.load(); settle()
        backend.pages += RelayStreamPage(listOf(relayEntry("deleted", 7, 100)), 7)
        backend.pages += RelayStreamPage(listOf(relayEntry("kept", 8, 200)), 8)
        relay.onEvent(FeedEvent.Resync)
        hold.complete(Unit); settle()
        assertEquals(listOf("kept"), ids())
        assertEquals(listOf(0L, 0L), backend.asked)
    }

    @Test fun aFailedReadKeepsWhatItHadAndSaysSo() {
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 100)), 1)
        relay.load(); settle()
        backend.failure = IOException("offline")
        relay.load(); settle()
        assertEquals(listOf("a"), ids())
        assertTrue(relay.state.value.streamError.startsWith("Cannot reach the desktop"))
        assertTrue(relay.state.value.rollupError.startsWith("Cannot reach the desktop"))
        backend.failure = null
        relay.load(); settle()
        assertEquals("" to "", relay.state.value.streamError to relay.state.value.rollupError)
    }

    @Test fun anOlderDesktopIsNamedAndARevokedOneEndsThePairing() {
        backend.failure = ApiException(404, "Not found")
        relay.load(); settle()
        assertEquals("This desktop does not offer Relay yet. Update Buildmesh on the desktop.", relay.state.value.streamError)
        assertEquals(0, rejected)
        backend.failure = ApiException(401, "Unauthorized")
        relay.load(); settle()
        assertTrue(rejected > 0)
    }

    @Test fun readingMovesTheSharedCursorsForwardOnly() {
        relay.markRelayRead(); settle()
        assertEquals(emptyList<Pair<Long, Long?>>(), backend.read)
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 9_000)), 1)
        backend.cursors = mapOf(4L to 500L)
        relay.load(); settle()
        relay.markRelayRead(); settle()
        relay.markChannelRead(4, 400); relay.markChannelRead(4, 600); relay.markChannelRead(4, 600); settle()
        assertEquals(listOf(9_000L to null, 600L to 4L), backend.read)
        relay.onEvent(FeedEvent.RelayReadUpdated(4, 900))
        assertEquals(900L, relay.channelReadAt(4))
        relay.onEvent(FeedEvent.RelayReadUpdated(4, 100))
        assertEquals(900L, relay.channelReadAt(4))
    }

    @Test fun aReadThatDidNotReachTheDesktopIsSentAgain() {
        backend.readFailure = IOException("offline")
        relay.markChannelRead(4, 600); settle()
        assertEquals(0L, relay.channelReadAt(4))
        relay.markChannelRead(4, 600); settle()
        backend.readFailure = null
        relay.load(); settle()
        assertEquals(600L, relay.channelReadAt(4))
        relay.load(); relay.markChannelRead(4, 600); settle()
        assertEquals(List(3) { 600L to 4L }, backend.read)
    }

    @Test fun relayIsMarkedReadOncePerNewRow() {
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 9_000)), 1)
        relay.load(); settle()
        repeat(3) { relay.markRelayRead(); settle() }
        backend.pages += RelayStreamPage(listOf(relayEntry("b", 2, 9_500)), 2)
        relay.onEvent(FeedEvent.RelayUpdated(2)); settle()
        relay.markRelayRead(); settle()
        assertEquals(listOf(9_000L to null, 9_500L to null), backend.read)
    }

    @Test fun thePhonesOwnClockNeverMarksRelayRead() {
        backend.rollupFailure = IOException("offline")
        backend.pages += RelayStreamPage(listOf(relayEntry("a", 1, 100)), 1)
        relay.load(); settle()
        relay.markRelayRead(); settle()
        assertEquals(listOf(100L to null), backend.read)
    }

    @Test fun aCommandKeepsTheFilters() {
        relay.toggleKind(RelayKind.Merged)
        relay.filterMesh(1)
        relay.editDraft("/help")
        relay.send(world) { "Commands" }
        assertEquals(RelayView(setOf(RelayKind.Merged), 1), relay.state.value.view)
    }

    @Test fun aSentMessageClearsTheDraftAndTheFiltersThatWouldHideIt() {
        relay.toggleKind(RelayKind.Merged)
        relay.filterMesh(1)
        send("@api/one go")
        assertEquals(listOf("go" to listOf(RelayTarget(1, 10))), backend.sent)
        assertEquals("", relay.state.value.draft)
        assertEquals("", preferences.saved["relay-draft"])
        assertEquals(RelayView(), relay.state.value.view)
        relay.toggleKind(RelayKind.Messages)
        send("@api/one again")
        assertEquals(setOf(RelayKind.Messages), relay.state.value.view.kinds)
    }

    @Test fun aPartialDeliveryNamesWhoMissedItAndKeepsTheDraft() {
        backend.outcome = RoomSendOutcome(listOf(RoomSendFailure("api / two", 11, "The node has stopped.")), null)
        send("@api/one @api/two go")
        assertEquals("Delivered to 1 of 2. Not delivered:\napi / two: The node has stopped.", relay.state.value.composerError)
        assertEquals("@api/one @api/two go", relay.state.value.draft)
        assertFalse(relay.state.value.sending)
    }

    @Test fun aBusyCompanionIsNotInterruptedWithoutBeingAsked() {
        backend.task = task(1, "running")
        relay.load(); settle()
        send("What changed?")
        assertTrue(relay.state.value.busyPrompt)
        assertEquals(0, backend.sent.size)
        send("@api/one go")
        assertEquals(1, backend.sent.size)
        send("What changed?", cancelRunning = true)
        assertEquals("What changed?", backend.sent.last().first)
        assertFalse(relay.state.value.busyPrompt)
    }

    @Test fun aTaskThatFinishedBeforeTheCancelDoesNotHoldBackTheMessage() {
        backend.task = task(1, "running")
        backend.finishesFirst = true
        backend.cancelRefusal = ApiException(409, "Task has already finished")
        relay.load(); settle()
        send("What changed?", cancelRunning = true)
        assertEquals(listOf("What changed?"), backend.sent.map { it.first })
        assertEquals("", relay.state.value.composerError)
    }

    @Test fun aRefusedCancelIsReportedWhileCompanionStillRuns() {
        backend.task = task(1, "running")
        backend.cancelRefusal = ApiException(409, "Not now")
        relay.load(); settle()
        send("What changed?", cancelRunning = true)
        assertEquals("Not now", relay.state.value.composerError)
        assertEquals("What changed?", relay.state.value.draft)
        assertEquals(0, backend.sent.size)
    }

    @Test fun theBusyPromptLeavesWithTheMessageItWasAbout() {
        backend.task = task(1, "running")
        relay.load(); settle()
        listOf("/nothing", "").forEach { next ->
            send("What changed?")
            assertTrue(relay.state.value.busyPrompt)
            send(next)
            assertFalse(relay.state.value.busyPrompt)
        }
        send("What changed?")
        relay.editDraft("/help")
        relay.send(world) { "Commands" }
        assertFalse(relay.state.value.busyPrompt)
    }

    @Test fun pairingAgainDropsAReadAndASendInFlight() {
        val hold = CompletableDeferred<Unit>()
        backend.hold = hold
        backend.pages += RelayStreamPage(listOf(relayEntry("other-desktop", 3, 100)), 3)
        relay.load(); settle()
        send("@api/one go")
        assertTrue(relay.state.value.sending)
        preferences.saved["relay-draft"] = "written for the new desktop"
        relay.restore()
        hold.complete(Unit); settle()
        assertEquals(emptyList<String>(), ids())
        assertEquals("written for the new desktop", relay.state.value.draft)
        assertFalse(relay.state.value.sending)
        assertEquals(0L, relay.state.value.latestSeq)
        relay.load(); settle()
        assertEquals(listOf("other-desktop"), ids())
    }

    @Test fun aCompanionThatDoesNotStopKeepsTheDraft() {
        backend.task = task(1, "running")
        backend.stopsOnCancel = false
        relay.load(); settle()
        send("What changed?", cancelRunning = true)
        assertEquals("Companion is still stopping its last task. Send again in a moment.", relay.state.value.composerError)
        assertEquals("What changed?", relay.state.value.draft)
        assertEquals(0, backend.sent.size)
    }

    @Test fun onlyTheNewestCardOfTheWaitingTaskCanBeAnswered() {
        val action = RoomAction("proposed", "t", "Close it", emptyList(), emptyList(), null)
        backend.pages += RelayStreamPage(listOf("old", "new").mapIndexed { index, id ->
            relayEntry(id, index + 1L, index + 1L, "action", message = roomMessage(id, index + 1L).copy(action = action))
        }, 2)
        backend.task = task(1, "confirming", confirmation = "Close it?")
        relay.load(); settle()
        assertEquals(ActionDecisions("t", "t", "new"), relay.state.value.decisions())
        relay.respondCompanion(false); settle()
        assertEquals(listOf(false), backend.answered)
        assertFalse(relay.state.value.companionBusy)
        assertFalse(relay.state.value.deciding)
    }

    @Test fun aRestartedDesktopsTaskReplacesAStaleOne() {
        relay.onEvent(FeedEvent.CompanionUpdated(task(9, "running", generation = 5)))
        assertTrue(relay.state.value.companionBusy)
        backend.task = task(1, "completed", generation = 1)
        relay.load(); settle()
        assertFalse(relay.state.value.companionBusy)
    }

    @Test fun commandsRunWithoutSendingAndAFailedOneKeepsTheDraft() {
        relay.editDraft("/help")
        relay.send(world) { "/help: List these commands" }
        assertEquals("/help: List these commands", relay.state.value.composerNotice)
        assertEquals("", relay.state.value.draft)
        relay.editDraft("/spawn @api go")
        relay.send(world) { throw IllegalStateException("Capture already holds an unsent prompt.") }
        assertEquals("/spawn @api go", relay.state.value.draft)
        assertEquals("Capture already holds an unsent prompt.", relay.state.value.composerError)
        assertEquals(0, backend.sent.size)
    }

    @Test fun theViewAndDraftComeBackAfterARestart() {
        relay.toggleKind(RelayKind.Failed)
        relay.filterMesh(1)
        relay.setFullMessages(true)
        relay.toggleWorking()
        relay.editDraft("half a thought")
        val next = RelayController(scope, { backend }, preferences, {}, clock = { 0 })
        next.restore()
        assertEquals(RelayView(setOf(RelayKind.Failed), 1, fullMessages = true, workingOpen = true), next.state.value.view)
        assertEquals("half a thought", next.state.value.draft)
        preferences.saved["relay-view"] = "not json"
        next.restore()
        assertEquals(RelayView(), next.state.value.view)
    }

    @Test fun choosingEveryKindIsTheSameAsChoosingNone() {
        RelayKind.entries.forEach(relay::toggleKind)
        assertEquals(emptySet<RelayKind>(), relay.state.value.view.kinds)
    }

    private fun card(nodeId: Long) = RollupCard("node/$nodeId", 1, "api", nodeId, "one", null, "question", "Which?", emptyList(), 0)
}

private fun task(revision: Long, status: String, confirmation: String? = null, generation: Long = 1): JsonObject = buildJsonObject {
    put("id", "t")
    put("revision", revision)
    put("generation", generation)
    put("status", status)
    confirmation?.let { put("confirmation", it) }
    put("steps", buildJsonArray { add("Reading") })
}
