package dev.buildmesh.remote

enum class RelayKind(val id: String, val label: String) {
    NeedsYou("needs_you", "Needs you"),
    Updates("updates", "Updates"),
    Merged("merged", "Merged"),
    GitHub("github", "GitHub"),
    Circuits("circuits", "Circuits"),
    Failed("failed", "Failed"),
    Messages("messages", "Messages"),
}

fun kindsOf(entry: RelayMessage): Set<RelayKind> = when (entry.category) {
    "needs_you", "blocked" -> setOf(RelayKind.NeedsYou)
    "progress", "check_in" -> setOf(RelayKind.Updates)
    "pr_merged" -> setOf(RelayKind.Merged, RelayKind.GitHub)
    "pr_opened", "pr_closed", "issue_opened", "issue_closed" -> setOf(RelayKind.GitHub)
    "circuit_outcome" -> if (entry.message.circuit?.state == "failed") setOf(RelayKind.Circuits, RelayKind.Failed) else setOf(RelayKind.Circuits)
    "failed" -> setOf(RelayKind.Failed)
    "reply" -> setOf(RelayKind.Messages, RelayKind.Updates)
    "directive", "companion", "action" -> setOf(RelayKind.Messages)
    else -> emptySet()
}

fun matchesKinds(entry: RelayMessage, kinds: Set<RelayKind>): Boolean =
    kinds.isEmpty() || kindsOf(entry).any { it in kinds }

private const val RELAY_KEEP = 7000

fun mergeRelayMessages(current: List<RelayMessage>, incoming: List<RelayMessage>): List<RelayMessage> {
    if (incoming.isEmpty()) return current
    val byId = current.associateByTo(LinkedHashMap()) { it.message.id }
    for (entry in incoming) {
        val known = byId[entry.message.id]
        if (known == null || known.seq <= entry.seq) byId[entry.message.id] = entry
    }
    return byId.values.sortedWith(compareBy({ it.message.at }, { it.seq })).takeLast(RELAY_KEEP)
}

private val LINE_MARKER = Regex("^\\s*(?:#{1,6}\\s+|>\\s?|[-*+]\\s+|\\d+[.)]\\s+)")
private val MARKDOWN_LINK = Regex("!?\\[([^\\]]*)\\]\\([^)]*\\)")
private val MARKDOWN_MARK = Regex("\\*\\*|__|~~|`")
private val BLANKS = Regex("\\s+")
private val TABLE_RULE = Regex("\\s*\\|?\\s*:?-+:?\\s*(?:\\|\\s*:?-+:?\\s*)*\\|?\\s*")
private val TABLE_EDGE = Regex("^\\||\\|$")
private val CELL_BREAK = Regex("(?<!\\\\)\\|")
private val HEADING = Regex("^\\s*#{1,6}\\s")
private val RULE_LINE = Regex("[-=|:\\s]+")
private val LIST_ITEM = Regex("^\\s*(?:[-*+]|\\d+[.)])\\s")
private const val PHRASE_END = ".!?:;,…"

fun plainLine(line: String): String = line
    .replaceFirst(LINE_MARKER, "")
    .replace(MARKDOWN_LINK) { it.groupValues[1] }
    .replace(MARKDOWN_MARK, "")
    .replace(BLANKS, " ")
    .trim()

private fun tableRow(line: String): String {
    val cells = line.trim().replace(TABLE_EDGE, "").split(CELL_BREAK).map { it.replace("\\|", "|").trim() }.filter { it.isNotEmpty() }
    return if (cells.size < 2) cells.firstOrNull().orEmpty() else "${cells[0]}: ${cells.drop(1).joinToString(", ")}"
}

fun headlineOf(text: String): String {
    val headline = StringBuilder()
    var blockStarts = false
    var inTable = false
    val lines = text.split("\n")
    for ((index, source) in lines.withIndex()) {
        val rule = lines.getOrNull(index + 1).orEmpty()
        if ('|' in source && '|' in rule && TABLE_RULE.matches(rule) && lines.getOrNull(index + 2)?.contains('|') == true) {
            inTable = true
            continue
        }
        inTable = inTable && '|' in source
        val line = plainLine(if (inTable && !TABLE_RULE.matches(source)) tableRow(source) else source)
        val heading = HEADING.containsMatchIn(source)
        if (line.isEmpty() || RULE_LINE.matches(line)) {
            blockStarts = true
            continue
        }
        val newBlock = blockStarts || heading || inTable || LIST_ITEM.containsMatchIn(source)
        if (headline.isNotEmpty()) headline.append(if (newBlock && headline.last() !in PHRASE_END) " · " else " ")
        headline.append(line)
        blockStarts = heading
    }
    return headline.toString()
}

private val SENTENCE_BREAK = Regex("[.!?][\"')]*(?= \\S)|(?= · )")
private val ABBREVIATION = Regex("(?:^|[\\s(\"'])(?:e\\.g|i\\.e|cf|vs|approx|Dr|Mr|Mrs|Ms)\\.$", RegexOption.IGNORE_CASE)
private val NUMBERED = Regex("(?:^|[\\s(\"'])(?:Fig|No|Nos|Sec|Vol)\\.$", RegexOption.IGNORE_CASE)
private val MID_SENTENCE = Regex("(?:\\betc\\.|\\.\\.\\.)$", RegexOption.IGNORE_CASE)
private val LIST_NUMBER = Regex("\\d+\\.")
private val DIGIT_NEXT = Regex("^ \\d")
private val LOWERCASE_NEXT = Regex("^ [a-z]")

fun splitLead(headline: String): Pair<String, String> {
    for (match in SENTENCE_BREAK.findAll(headline)) {
        val end = match.range.last + 1
        val lead = headline.substring(0, end)
        val rest = headline.substring(end)
        val continues = ABBREVIATION.containsMatchIn(lead) || LIST_NUMBER.matches(lead) ||
            (NUMBERED.containsMatchIn(lead) && DIGIT_NEXT.containsMatchIn(rest)) ||
            (MID_SENTENCE.containsMatchIn(lead) && LOWERCASE_NEXT.containsMatchIn(rest))
        if (!continues) return lead to rest
    }
    return headline to ""
}

private const val SOURCE_RUN_MS = 10 * 60_000L

private fun sourceKey(entry: RelayMessage): List<Any?> {
    val message = entry.message
    val circuit = message.circuit
    val node: Any? = when {
        message.kind == "user" -> message.recipientNodeId ?: message.recipient
        circuit != null -> circuit.nodeId ?: circuit.nodeName
        else -> message.nodeId ?: message.author
    }
    return listOf(if (message.kind == "user" || message.kind == "assistant") message.kind else "node", entry.meshId, node)
}

data class RelayRowModel(val entry: RelayMessage, val newDay: Boolean, val startsRun: Boolean, val named: Boolean)

fun relayRows(entries: List<RelayMessage>): List<RelayRowModel> {
    var previous: RelayMessage? = null
    var namedAt = 0L
    return entries.map { entry ->
        val at = entry.message.at
        val urgent = entry.category in setOf("needs_you", "blocked", "failed") || entry.message.circuit?.state == "failed"
        val newDay = previous?.let { localDay(it.message.at) != localDay(at) } ?: true
        val startsRun = newDay || previous?.let(::sourceKey) != sourceKey(entry)
        val named = startsRun || urgent || at - namedAt >= SOURCE_RUN_MS
        if (named) namedAt = at
        previous = entry
        RelayRowModel(entry, newDay, startsRun, named)
    }
}

fun latestUpdates(messages: List<RelayMessage>): Map<Long, String> {
    val latest = mutableMapOf<Long, RoomMessage>()
    for (entry in messages) {
        val nodeId = entry.message.nodeId ?: continue
        if (entry.category in setOf("progress", "reply", "check_in")) latest[nodeId] = entry.message
    }
    return latest.mapValues { headlineOf(it.value.text) }
}

enum class RelayIconKind(val label: String) {
    Waiting("Needs you"),
    Asked("Answered"),
    Failed("Failed"),
    Merged("Merged"),
    PrOpened("Pull request opened"),
    PrClosed("Pull request closed"),
    IssueOpened("Issue opened"),
    IssueClosed("Issue closed"),
    Circuit("Circuit"),
    Update("Update"),
    You("From you"),
    Companion("Companion"),
    Quiet("Quiet"),
}

fun relayIconOf(entry: RelayMessage): RelayIconKind {
    val fromYou = entry.message.kind == "user"
    return when (entry.category) {
        "needs_you", "blocked" -> if (entry.resolvedAt == null) RelayIconKind.Waiting else RelayIconKind.Asked
        "failed" -> RelayIconKind.Failed
        "pr_merged" -> RelayIconKind.Merged
        "pr_opened" -> RelayIconKind.PrOpened
        "pr_closed" -> RelayIconKind.PrClosed
        "issue_opened" -> RelayIconKind.IssueOpened
        "issue_closed" -> RelayIconKind.IssueClosed
        "circuit_outcome" -> if (entry.message.circuit?.state == "failed") RelayIconKind.Failed else RelayIconKind.Circuit
        "companion", "action" -> if (fromYou) RelayIconKind.You else RelayIconKind.Companion
        "directive" -> RelayIconKind.You
        else -> if (fromYou) RelayIconKind.You else RelayIconKind.Update
    }
}

fun signalLabel(signal: String): String = when (signal) {
    "question" -> "Question"
    "permission" -> "Permission"
    "input" -> "Needs input"
    "blocked" -> "Blocked"
    "quiet" -> "Quiet"
    "error_loop" -> "Error loop"
    else -> "Needs attention"
}

fun issueVerb(entry: RelayMessage): String = when {
    entry.category == "issue_opened" -> "Opened issue"
    entry.issue?.stateReason == "not_planned" -> "Closed as not planned"
    entry.issue?.stateReason == "duplicate" -> "Closed as a duplicate"
    else -> "Closed issue"
}

fun pullRequestVerb(entry: RelayMessage): String = when (entry.category) {
    "pr_opened" -> if (entry.message.pr?.draft == true) "Opened draft PR" else "Opened PR"
    "pr_closed" -> "Closed without merging"
    else -> "Merged"
}

fun questionWithoutChoices(message: RoomMessage): String {
    val offered = message.choices.map { "- $it" }.toSet()
    return message.text.split("\n").filterNot { it in offered }.joinToString("\n")
}

private val RUN_OUTCOME = mapOf(
    "completed" to "finished",
    "failed" to "failed",
    "cancelled" to "was cancelled",
    "paused" to "is paused and waiting for you",
)

fun circuitRunSummary(circuit: RoomCircuitRun): String = listOfNotNull(
    "${circuit.name} ${RUN_OUTCOME[circuit.state] ?: circuit.state}",
    circuit.subject?.takeIf { it.isNotEmpty() && it != circuit.nodeName },
    circuit.lastStep?.takeIf { it.isNotEmpty() }?.let { "stopped at ${it.replace('_', ' ')}" },
    circuit.durationMs?.let { "ran ${formatElapsed(it)}" },
).joinToString(" · ")

enum class ActionStanding(val label: String, val note: String? = null) {
    Awaiting("Needs your confirmation"),
    Waiting("Preparing"),
    Unrecorded("Outcome not recorded", "Buildmesh could not record what happened to this action. Ask Companion before repeating it."),
    Unanswered("Not run", "Buildmesh closed before this was confirmed, so nothing was changed."),
    Running("Running"),
    Interrupted("Interrupted", "Buildmesh closed while this was running. Check what happened before asking again."),
    Succeeded("Done"),
    Partial("Partly done"),
    Failed("Failed"),
    Cancelled("Cancelled", "Nothing was changed."),
    Unknown("Unknown state", "This desktop reports a state this phone does not know. Update Buildmesh on this phone."),
}

data class ActionDecisions(val activeTaskId: String? = null, val awaitingTaskId: String? = null, val awaitingMessageId: String? = null)

fun actionStanding(messageId: String, action: RoomAction, decisions: ActionDecisions): ActionStanding {
    val live = decisions.activeTaskId == action.taskId
    return when (action.state) {
        "proposed" -> when {
            !live -> ActionStanding.Unanswered
            decisions.awaitingTaskId != action.taskId -> ActionStanding.Waiting
            decisions.awaitingMessageId == messageId -> ActionStanding.Awaiting
            else -> ActionStanding.Unrecorded
        }
        "running" -> if (live) ActionStanding.Running else ActionStanding.Interrupted
        "succeeded" -> ActionStanding.Succeeded
        "partial" -> ActionStanding.Partial
        "failed" -> ActionStanding.Failed
        "cancelled" -> ActionStanding.Cancelled
        else -> ActionStanding.Unknown
    }
}
