package dev.buildmesh.remote

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class NodeControlsTest {
    private val providers = MobileWireFixtures.array("providers").map { it.jsonObject }

    private fun node(
        provider: String,
        status: String = "error",
        cliSessionId: String? = null,
        launchConfiguration: JsonObject? = null,
        lifecycle: JsonObject? = null,
    ) = buildJsonObject {
        put("id", 7)
        put("provider", provider)
        put("status", status)
        put("cli_session_id", cliSessionId?.let(::JsonPrimitive) ?: JsonNull)
        if (launchConfiguration != null) put("launch_configuration", launchConfiguration)
        if (lifecycle != null) put("lifecycle", lifecycle)
    }

    private fun lifecycle(kind: String, status: String = "idle") = buildJsonObject {
        put("session_id", 7)
        put("kind", kind)
        put("status", status)
        put("timestamp", "2026-09-29T12:00:00.123456789+00:00")
        put("signal_health", "ok")
    }

    private val endings = listOf(lifecycle("session_exited"), lifecycle("process_idle"))

    @Test fun anAgentWhoseProcessEndedTakesNoReply() {
        for (ending in endings) {
            assertFalse("$ending", acceptsReply(node("claude", "idle", "session-1", lifecycle = ending)))
            assertFalse("$ending", acceptsReply(node("terminal", "idle", lifecycle = ending)))
        }
    }

    @Test fun repliesStayOpenWhereTheProcessIsNotKnownToHaveEnded() {
        for (status in listOf("idle", "ready", "awaiting_input")) assertTrue(status, acceptsReply(node("claude", status)))
        for (ending in endings) for (status in listOf("ready", "awaiting_input")) {
            assertTrue("$status $ending", acceptsReply(node("claude", status, lifecycle = ending)))
        }
        assertTrue(acceptsReply(node("claude", "idle", lifecycle = lifecycle("session_exited", "suspended"))))
        assertTrue(acceptsReply(node("claude", "idle", lifecycle = lifecycle("signal_unavailable"))))
        for (status in listOf("running", "pending", "spawning", "suspended", "error", "lost", "completed", "archived")) {
            assertFalse(status, acceptsReply(node("claude", status)))
        }
    }

    @Test fun theDisabledReplyBoxNamesTheWayOnForAnEndedAgent() {
        for (ending in endings) {
            fun text(provider: String, session: String?, rows: List<JsonObject> = providers) =
                replyUnavailableText(node(provider, "idle", session, lifecycle = ending), rows)
            assertEquals("Resume the agent to reply", text("claude", "session-1"))
            assertEquals("Restart the agent to reply", text("claude", null))
            assertEquals("Start it on the desktop", text("terminal", null))
            assertEquals("Start it on the desktop", text("claude", "session-1", emptyList()))
        }
    }

    @Test fun everyOtherDisabledReplyBoxNamesReady() {
        for (status in listOf("running", "suspended", "error", "idle")) {
            assertEquals(status, "Available when Ready", replyUnavailableText(node("claude", status, "session-1"), providers))
        }
        assertEquals(
            "Available when Ready",
            replyUnavailableText(node("claude", "running", "session-1", lifecycle = endings.first()), providers),
        )
    }

    private fun JsonObject.withProcess(running: Boolean) = JsonObject(this + ("process_running" to JsonPrimitive(running)))

    @Test fun anIdleAgentWithoutAProcessTakesNoReplyAndNamesTheWayOn() {
        fun ended(provider: String, session: String?) = node(provider, "idle", session).withProcess(false)
        for (session in listOf("session-1", null)) assertFalse(acceptsReply(ended("claude", session)))
        assertEquals("Resume the agent to reply", replyUnavailableText(ended("claude", "session-1"), providers))
        assertEquals("Restart the agent to reply", replyUnavailableText(ended("claude", null), providers))
        assertEquals("Start it on the desktop", replyUnavailableText(ended("terminal", null), providers))
        val stillReported = node("claude", "idle", lifecycle = lifecycle("signal_unavailable")).withProcess(false)
        assertFalse(acceptsReply(stillReported))
    }

    @Test fun theReplyBoxReadsTheProcessAndTheStatusTogether() {
        for (status in listOf("ready", "awaiting_input")) assertTrue(status, acceptsReply(node("claude", status).withProcess(false)))
        assertTrue(acceptsReply(node("claude", "idle").withProcess(true)))
        for (ending in endings) assertFalse("$ending", acceptsReply(node("claude", "idle", lifecycle = ending).withProcess(true)))
    }

    private val statuses = listOf(
        "idle", "suspended", "error", "lost", "completed", "running", "ready", "awaiting_input", "pending", "spawning",
    )

    @Test fun theTerminalTakesNoInputWithoutAProcess() {
        for (ending in endings) {
            assertFalse("$ending", terminalTakesInput(true, node("claude", "idle", lifecycle = ending)))
            assertFalse("$ending", terminalTakesInput(true, node("claude", "idle", lifecycle = ending).withProcess(true)))
        }
        for (status in statuses) {
            assertFalse(status, terminalTakesInput(true, node("claude", status).withProcess(false)))
        }
    }

    @Test fun theNoticeNamesTheDesktopWhereItOffersAStart() {
        fun text(status: String, session: String?, rows: List<JsonObject> = providers, loaded: Boolean = true) =
            noProcessText(node("claude", status, session).withProcess(false), rows, loaded)
        assertEquals("This agent's process is not running.", text("idle", "session-1"))
        assertEquals("This agent's process is not running.", text("idle", "session-1", emptyList(), loaded = false))
        for (status in listOf("idle", "suspended", "error", "lost")) {
            assertEquals(status, "This agent's process is not running. Start it on the desktop.", text(status, null, emptyList()))
        }
        for (status in listOf("completed", "running", "ready", "awaiting_input")) {
            assertEquals(status, "This agent's process is not running.", text(status, "session-1"))
        }
        for (status in listOf("pending", "spawning")) for (loaded in listOf(true, false)) {
            assertEquals(status, "This agent's process is not running yet.", text(status, "session-1", loaded = loaded))
        }
    }

    @Test fun theTerminalTakesInputWhereTheProcessIsNotKnownToBeGone() {
        for (status in statuses) {
            assertTrue(status, terminalTakesInput(true, node("claude", status)))
            assertTrue(status, terminalTakesInput(true, node("claude", status).withProcess(true)))
        }
        assertTrue(terminalTakesInput(true, null))
        assertFalse(terminalTakesInput(false, null))
        assertFalse(terminalTakesInput(false, node("claude", "ready").withProcess(true)))
    }

    @Test fun anIdleAgentIsOfferedResumeOrRestartButNeverBoth() {
        for (ending in endings + null) {
            val captured = node("claude", "idle", "session-1", lifecycle = ending)
            assertTrue(canResumeNode(captured, providers))
            assertFalse(canRestartNode(captured, providers))
            for (session in listOf(null, "  ")) {
                val fresh = node("claude", "idle", session, lifecycle = ending)
                assertFalse(canResumeNode(fresh, providers))
                assertTrue(canRestartNode(fresh, providers))
            }
            for (session in listOf(null, "session-1")) {
                val terminal = node("terminal", "idle", session, lifecycle = ending)
                assertFalse(canResumeNode(terminal, providers))
                assertFalse(canRestartNode(terminal, providers))
                val unloaded = node("claude", "idle", session, lifecycle = ending)
                assertFalse(canResumeNode(unloaded, emptyList()))
                assertFalse(canRestartNode(unloaded, emptyList()))
            }
        }
    }

    @Test fun restartIsOfferedOnlyWhenTheHarnessSupportsResume() {
        assertTrue(canRestartNode(node("claude", "error"), providers))
        assertFalse(canRestartNode(node("terminal", "error"), providers))
        assertTrue(canRestartNode(node("claude", "error", "session-1"), providers))
        assertFalse(canRestartNode(node("claude", "suspended"), providers))
    }

    @Test fun resumeNeedsACapturedSessionAndResumeSupport() {
        assertTrue(canResumeNode(node("claude", "suspended", "session-1"), providers))
        assertFalse(canResumeNode(node("claude", "suspended", "  "), providers))
        assertFalse(canResumeNode(node("claude", "suspended", null), providers))
        assertFalse(canResumeNode(node("terminal", "suspended", "session-1"), providers))
        assertFalse(canResumeNode(node("claude", "error", "session-1"), providers))
    }

    @Test fun launchConfigurationIdsResolveTheHarnessRow() {
        val saved = buildJsonObject {
            put("id", "launch/405f11ec")
            putJsonObject("resolved") {
                putJsonObject("harness") { put("id", "claude"); put("harness", "claude") }
            }
        }
        val savedNode = node("unknown-provider", "error", launchConfiguration = saved)
        assertEquals("launch/405f11ec", providerForNode(savedNode, providers)?.text("id"))
        assertTrue(supportsResumeForNode(savedNode, providers))
        val resolved = buildJsonObject {
            putJsonObject("resolved") {
                putJsonObject("harness") { put("id", "claude"); put("harness", "claude") }
            }
        }
        assertTrue(supportsResumeForNode(node("unknown-provider", launchConfiguration = resolved), providers))
    }

    @Test fun anUnknownHarnessOrAnEmptyProviderListFailsClosed() {
        val unknown = node("mystery", "error")
        assertNull(providerForNode(unknown, providers))
        assertFalse(supportsResumeForNode(unknown, providers))
        assertFalse(canRestartNode(unknown, providers))
        assertFalse(canRestartNode(node("claude", "error"), emptyList()))
        val incomplete = listOf(Json.parseToJsonElement("""{"id":"claude","harness_id":"claude"}""").jsonObject)
        assertFalse(supportsResumeForNode(node("claude", "error"), incomplete))
    }
}
