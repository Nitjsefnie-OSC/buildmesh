package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class RelayWireTest {
    private val page = readRelayStream(MobileWireFixtures.body("relay_stream"))
    private fun row(category: String) = page.messages.single { it.category == category }

    @Test fun theStreamKeepsWhatEachRowShows() {
        assertEquals(9L, page.latestSeq)
        assertEquals(1_793_793_650_000, row("needs_you").resolvedAt)
        assertEquals("Which parser?", questionWithoutChoices(row("needs_you").message))
        assertEquals("Created agent", row("directive").message.recipient)
        assertEquals("Opened PR", pullRequestVerb(row("pr_opened")))
        assertEquals(RelayIssue(77, "https://github.com/octo/repo/issues/77", "Deadline is off by one", "not_planned"), row("issue_closed").issue)
        assertEquals("Review failed · Fix deadline · stopped at review pass · ran 1h 5m", circuitRunSummary(row("circuit_outcome").message.circuit!!))
        assertEquals(17L, row("circuit_outcome").message.circuit?.nodeId)
        assertNull(row("companion").meshId)
        assertEquals(17L, nodeIdFromLink("buildmesh://node/17"))
    }

    @Test fun anActionKeepsItsFieldsAndResults() {
        val action = row("action").message.action!!
        assertEquals("partial", action.state)
        assertEquals(MobileWireFixtures.obj("companion_task").text("id"), action.taskId)
        assertEquals(listOf(RoomActionField("Title", "Deadline is off by one")), action.fields)
        assertEquals(
            RoomActionResult("#78 Deadline is off by one", "https://github.com/octo/repo/issues/78", 17, "Created", "Labels were not applied"),
            action.results.single(),
        )
        assertEquals("One step failed", action.error)
    }

    @Test fun theRollupKeepsItsCards() {
        val rollup = readFleetRollup(MobileWireFixtures.body("relay_rollup"))
        assertEquals(1_793_794_000_000, rollup.generatedAt)
        assertEquals(RollupCard("node/17", 3, "Buildmesh", 17, "Created agent", null, "question", "Which parser?", listOf("Existing parser", "New parser"), 1_793_793_600_000), rollup.needsYou.single())
        assertEquals("Error loop", signalLabel(rollup.stalled.single().signal))
        assertEquals(8L, rollup.stalled.single().runId)
        assertEquals(RollupWork("node/18", 3, "Buildmesh", 18, null, "Second agent", "running", "Running the suite", 1_793_793_800_000), rollup.working.single())
    }

    @Test fun readCursorsAndRequestsMatchTheDesktop() {
        assertEquals(mapOf(3L to 1_793_793_650_000), readChannelCursors(MobileWireFixtures.body("relay_unread")))
        assertEquals(MobileWireFixtures.body("relay_send_request"), relaySendBody("Use the existing parser.", listOf(RelayTarget(3, 17), RelayTarget(4, null))))
        assertEquals(MobileWireFixtures.body("relay_read_request"), relayReadBody(1_793_793_650_000, 3))
        val outcome = readRoomSendOutcome(MobileWireFixtures.body("relay_send_outcome"))
        assertEquals("Buildmesh / Created agent", outcome.failures.single().target)
        assertEquals("confirming", outcome.companionTask?.text("status"))
    }

    @Test fun aBodyThatIsNotRelayIsRefused() {
        assertThrows(IllegalStateException::class.java) { readRelayStream(Json.parseToJsonElement("""{"error":"not found"}""")) }
        assertThrows(IllegalStateException::class.java) { readFleetRollup(Json.parseToJsonElement("[]")) }
    }

    @Test fun relayFramesAreRead() {
        assertEquals(FeedEvent.RelayUpdated(12), parseFeedEvent("""{"type":"relay-updated","seq":12}"""))
        assertEquals(FeedEvent.RelayRollupUpdated, parseFeedEvent("""{"type":"relay-rollup-updated"}"""))
        assertEquals(FeedEvent.RelayReadUpdated(4, 900), parseFeedEvent("""{"type":"relay-read-updated","scope":"mesh/4","read_at":900}"""))
        assertEquals(FeedEvent.RelayReadUpdated(null, 900), parseFeedEvent("""{"type":"relay-read-updated","scope":"relay","read_at":900}"""))
        assertEquals(FeedEvent.Resync, parseFeedEvent("""{"type":"resync"}"""))
    }
}
