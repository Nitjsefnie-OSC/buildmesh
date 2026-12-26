package dev.buildmesh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayTextTest {
    @Test fun aHeadlineReadsATableAsPhrases() {
        val text = "Both jobs run.\n\n| Job | State |\n|---|:--:|\n| Scan | due at 19:20 |\n| Pair | playing | early |\n\nMore later."
        assertEquals("Both jobs run. Scan: due at 19:20 · Pair: playing, early · More later.", headlineOf(text))
        assertEquals("Run a | b first. Then stop.", headlineOf("Run `a | b` first.\nThen stop."))
        assertTrue("Job | State" in headlineOf("| Job | State |\n|---|---|"))
    }

    @Test fun aHeadlineJoinsHeadingsAndLists() {
        val text = "## Root cause\n**The cookie** is set in `auth.ts` and again in the gateway.\n\n- Moved expiry\n  to the gateway\n- Added a test for both"
        assertEquals(
            "Root cause · The cookie is set in auth.ts and again in the gateway. Moved expiry to the gateway · Added a test for both",
            headlineOf(text),
        )
    }

    @Test fun theLeadIsTheFirstWholeSentence() {
        listOf(
            "Fixed v1.2.3, e.g. the parser." to " Next is the suite.",
            "Done." to " Next step is bigger.",
            "All green." to " Waiting on two approvals. Then ship.",
            "Fixed the parser, e.g. The tests pass." to " Next.",
            "Compared it with the old one, i.e. The slow path!" to " Next.",
            "See Fig. 2 and No. 7." to " Next.",
            "No." to " That path is unused.",
            "He said \"stop.\"" to " Then it stopped.",
            "Scan: due" to " · Pair: playing",
            "1. Rebase the branch." to " Then test.",
            "Done." to " npm test passes. All good.",
            "Moved the parser, lexer etc. into one file." to " Next.",
            "Hold on... still running." to " Next.",
            "One sentence only" to "",
        ).forEach { (lead, rest) -> assertEquals(lead to rest, splitLead(lead + rest)) }
    }

    @Test fun eachCategoryIsFiledUnderTheDesktopsKinds() {
        fun filed(category: String) = kindsOf(relayEntry("x", 1, 1, category)).map { it.id }.toSet()
        assertEquals(setOf("needs_you"), filed("needs_you"))
        assertEquals(setOf("needs_you"), filed("blocked"))
        assertEquals(setOf("updates"), filed("progress"))
        assertEquals(setOf("updates"), filed("check_in"))
        assertEquals(setOf("merged", "github"), filed("pr_merged"))
        listOf("pr_opened", "pr_closed", "issue_opened", "issue_closed").forEach { assertEquals(setOf("github"), filed(it)) }
        assertEquals(setOf("circuits"), filed("circuit_outcome"))
        assertEquals(setOf("failed"), filed("failed"))
        assertEquals(setOf("updates", "messages"), filed("reply"))
        listOf("companion", "action", "directive").forEach { assertEquals(setOf("messages"), filed(it)) }
        val failedRun = roomMessage("run", 1).copy(circuit = RoomCircuitRun(8, "Review", "failed"))
        assertTrue(matchesKinds(relayEntry("run", 1, 1, "circuit_outcome", message = failedRun), setOf(RelayKind.Failed)))
        assertTrue(matchesKinds(relayEntry("x", 1, 1, "failed"), emptySet()))
    }

    @Test fun theNewestVersionOfARowWinsAndRowsStayInTimeOrder() {
        val merged = mergeRelayMessages(
            listOf(relayEntry("q", 1, 100, "needs_you"), relayEntry("pr", 2, 200)),
            listOf(relayEntry("q", 3, 100, "needs_you", resolvedAt = 300), relayEntry("early", 4, 50)),
        )
        assertEquals(listOf("early", "q", "pr"), merged.map { it.message.id })
        assertEquals(300L, merged[1].resolvedAt)
        assertEquals(300L, mergeRelayMessages(merged, listOf(relayEntry("q", 1, 100, "needs_you")))[1].resolvedAt)
    }

    @Test fun aSourceIsNamedOncePerRunUnlessTheRowIsUrgentOrLate() {
        val start = 1_793_793_600_000L
        fun row(id: String, minutes: Long, category: String = "progress", nodeId: Long = 1): RelayMessage {
            val at = start + minutes * 60_000
            return relayEntry(id, minutes, at, category, message = roomMessage(id, at, nodeId = nodeId))
        }
        val rows = relayRows(listOf(row("a", 0), row("b", 1), row("c", 2, "failed"), row("d", 13), row("e", 14, nodeId = 2)))
        assertEquals(listOf(true, false, false, false, true), rows.map { it.startsRun })
        assertEquals(listOf(true, false, true, true, true), rows.map { it.named })
        assertEquals(listOf(true, false, false, false, false), rows.map { it.newDay })
    }

    @Test fun workingRowsShowTheLatestReport() {
        val updates = latestUpdates(listOf(
            relayEntry("a", 1, 1, "progress", message = roomMessage("a", 1, "Old", nodeId = 7)),
            relayEntry("b", 2, 2, "reply", message = roomMessage("b", 2, "## New\nDone", nodeId = 7)),
            relayEntry("c", 3, 3, "failed", message = roomMessage("c", 3, "Stopped", nodeId = 7)),
        ))
        assertEquals(mapOf(7L to "New · Done"), updates)
    }

    @Test fun anActionSaysWhatHappenedToIt() {
        fun standing(state: String, decisions: ActionDecisions) =
            actionStanding("m", RoomAction(state, "t", "Do it", emptyList(), emptyList(), null), decisions)
        val live = ActionDecisions("t", "t", "m")
        assertEquals(ActionStanding.Awaiting, standing("proposed", live))
        assertEquals(ActionStanding.Unrecorded, standing("proposed", live.copy(awaitingMessageId = "other")))
        assertEquals(ActionStanding.Waiting, standing("proposed", live.copy(awaitingTaskId = null)))
        assertEquals(ActionStanding.Unanswered, standing("proposed", ActionDecisions()))
        assertEquals(ActionStanding.Running, standing("running", live))
        assertEquals(ActionStanding.Interrupted, standing("running", ActionDecisions()))
        assertEquals(ActionStanding.Succeeded, standing("succeeded", ActionDecisions()))
        assertEquals(ActionStanding.Unknown, standing("something_new", ActionDecisions()))
    }

    @Test fun gitHubRowsSayWhatHappened() {
        val issue = relayEntry("i", 1, 1, "issue_closed").copy(issue = RelayIssue(7, "https://x", "T", "duplicate"))
        assertEquals("Closed as a duplicate", issueVerb(issue))
        assertEquals("Closed as not planned", issueVerb(issue.copy(issue = issue.issue!!.copy(stateReason = "not_planned"))))
        assertEquals("Closed issue", issueVerb(issue.copy(issue = issue.issue!!.copy(stateReason = null))))
        assertEquals("Opened issue", issueVerb(issue.copy(category = "issue_opened")))
        assertEquals("Closed without merging", pullRequestVerb(relayEntry("p", 1, 1, "pr_closed")))
        assertEquals("Merged", pullRequestVerb(relayEntry("p", 1, 1, "pr_merged")))
    }
}
