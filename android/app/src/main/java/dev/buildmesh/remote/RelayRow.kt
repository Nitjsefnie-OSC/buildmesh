package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import dev.buildmesh.remote.wire.NodeCircuitRun
import kotlinx.serialization.json.JsonObject

private const val HEADLINE_CHARS = 160
private const val HEADLINE_LINES = 3

class RelayPlaces(meshes: List<JsonObject>, nodes: List<JsonObject>, private val runs: List<NodeCircuitRun>) {
    private val meshById = meshes.associateBy { it.number("id") }
    private val nodeById = nodes.filter { it.text("status") != "archived" }.associateBy { it.number("id") }

    fun hasMesh(meshId: Long): Boolean = meshById.isEmpty() || meshId in meshById
    fun meshName(meshId: Long, fallback: String? = null): String =
        meshById[meshId]?.text("name") ?: fallback?.takeIf { it.isNotEmpty() } ?: "Mesh $meshId"
    fun meshColor(meshId: Long): Color = meshSwatchColor(meshId, meshById[meshId]?.text("color"))
    fun node(nodeId: Long?): JsonObject? = nodeId?.let { nodeById[it] }
    fun runNode(runId: Long?, nodeId: Long?): Long? = when {
        runId == null -> null
        node(nodeId) != null -> nodeId
        else -> runs.firstOrNull { it.run_id == runId }?.node_id?.takeIf { it in nodeById }
    }
}

class RelayLinks(
    val openNode: (Long) -> Unit,
    val openChanges: (Long) -> Unit,
    val openChannel: (Long) -> Unit,
    val openBuildmeshLink: (String, Long?) -> Unit,
)

@Composable
fun RelaySource(
    places: RelayPlaces,
    links: RelayLinks,
    meshId: Long?,
    modifier: Modifier = Modifier,
    meshName: String? = null,
    nodeId: Long? = null,
    name: String? = null,
    lead: (@Composable () -> Unit)? = null,
) {
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        lead?.invoke()
        if (!name.isNullOrEmpty()) {
            val live = places.node(nodeId) != null
            val label: @Composable () -> Unit = {
                Text(name, style = MaterialTheme.typography.labelLarge, color = if (live) MeshColors.text else MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (live && nodeId != null) TapTarget({ links.openNode(nodeId) }) { label() } else label()
        }
        if (meshId != null) {
            val mesh = places.meshName(meshId, meshName)
            TapTarget({ links.openChannel(meshId) }, Modifier.semantics { contentDescription = "Open the Channel for $mesh" }) {
                Text(mesh, style = MaterialTheme.typography.labelMedium, color = MeshColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun RowSource(entry: RelayMessage, places: RelayPlaces, links: RelayLinks, modifier: Modifier) {
    val message = entry.message
    when {
        message.kind == "user" -> RelaySource(
            places, links, entry.meshId.takeIf { message.recipient != null }, modifier,
            nodeId = message.recipientNodeId, name = message.recipient,
            lead = {
                Text(if (message.recipient == null) "You" else "You to", style = MaterialTheme.typography.labelLarge, color = MeshColors.text)
            },
        )
        message.kind == "assistant" -> RelaySource(
            places, links, entry.meshId, modifier,
            lead = {
                Text(if (entry.meshId == null) "Companion" else "Companion in", style = MaterialTheme.typography.labelLarge, color = MeshColors.violetStrong)
            },
        )
        message.circuit != null -> RelaySource(places, links, entry.meshId, modifier, nodeId = message.circuit.nodeId, name = message.circuit.nodeName)
        else -> RelaySource(places, links, entry.meshId, modifier, nodeId = message.nodeId, name = message.author.takeIf { message.nodeId != null })
    }
}

private fun labelColor(icon: RelayIconKind): Color = when (icon) {
    RelayIconKind.Waiting -> MeshColors.amberStrong
    RelayIconKind.Failed -> MeshColors.redStrong
    else -> MeshColors.text
}

@Composable
private fun RelayMessageBody(
    entry: RelayMessage,
    text: String,
    label: String?,
    fullMessages: Boolean,
    open: Boolean,
    onToggle: () -> Unit,
    places: RelayPlaces,
    links: RelayLinks,
) {
    val icon = relayIconOf(entry)
    val headline = remember(text) { headlineOf(text) }
    val short = headline.length <= HEADLINE_CHARS && !text.trim().contains('\n')
    val expanded = !short && (open || fullMessages)
    val color = labelColor(icon)
    if (expanded) {
        val node = places.node(entry.message.nodeId)
        Column {
            if (label != null) Text(label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = color)
            ChatMessageText(
                text = text,
                basePath = basePathOf(node),
                githubUrl = null,
                onOpenPath = { if (node != null) links.openChanges(node.number("id")) },
            )
            if (!fullMessages) {
                MeshTextButton(onClick = onToggle, quiet = true, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)) {
                    Text("Show less", style = MaterialTheme.typography.labelSmall)
                }
            }
        }
        return
    }
    val summary = remember(headline, label, color, MeshColors.text) {
        val (lead, rest) = if (icon == RelayIconKind.Waiting) headline to "" else splitLead(headline)
        buildAnnotatedString {
            if (label != null) withStyle(SpanStyle(color = color, fontWeight = FontWeight.SemiBold)) { append("$label ") }
            withStyle(SpanStyle(color = MeshColors.text)) { append(lead) }
            append(rest)
        }
    }
    if (short) Text(summary, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary)
    else Box(
        Modifier.fillMaxWidth().clickable(onClickLabel = "Show the full message", role = Role.Button, onClick = onToggle).heightIn(min = 48.dp),
        contentAlignment = Alignment.TopStart,
    ) {
        Text(summary, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary, maxLines = HEADLINE_LINES, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun GitHubLine(verb: String, number: Long, title: String, url: String) {
    val uriHandler = LocalUriHandler.current
    TapTarget({ if (isWebUrl(url)) runCatching { uriHandler.openUri(url) } }, Modifier.fillMaxWidth(), Alignment.TopStart) {
        Text(
            buildAnnotatedString {
                append("$verb ")
                withStyle(SpanStyle(color = MeshColors.text, textDecoration = TextDecoration.Underline)) { append("#$number $title") }
            },
            style = MaterialTheme.typography.bodyMedium,
            color = MeshColors.secondary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun RunLine(entry: RelayMessage, circuit: RoomCircuitRun, places: RelayPlaces, links: RelayLinks) {
    val nodeId = places.runNode(circuit.runId, circuit.nodeId)
    val line: @Composable () -> Unit = {
        Text(circuitRunSummary(circuit), style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary)
    }
    if (nodeId == null) line()
    else TapTarget({ links.openNode(nodeId) }, Modifier.fillMaxWidth().testTag("relay-run-${entry.message.id}"), Alignment.TopStart) { line() }
}

private data class StandingTone(val text: Color, val fill: Color, val border: Color)

private fun standingTone(standing: ActionStanding): StandingTone = when (standing) {
    ActionStanding.Awaiting, ActionStanding.Unrecorded, ActionStanding.Interrupted, ActionStanding.Partial ->
        StandingTone(MeshColors.amberStrong, MeshColors.amber.copy(alpha = 0.15f), MeshColors.attentionRing)
    ActionStanding.Succeeded -> StandingTone(MeshColors.greenStrong, MeshColors.green.copy(alpha = 0.10f), MeshColors.approveBorder)
    ActionStanding.Failed -> StandingTone(MeshColors.redStrong, MeshColors.red.copy(alpha = 0.10f), MeshColors.rejectBorder)
    else -> StandingTone(MeshColors.secondary, MeshColors.cardHover, MeshColors.borderDefault)
}

@Composable
internal fun RelayChip(label: String, color: Color, fill: Color, border: Color) {
    Surface(color = fill, shape = MaterialTheme.shapes.small, border = BorderStroke(1.dp, border)) {
        Text(label, style = MaterialTheme.typography.labelSmall, color = color, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
    }
}

@Composable
private fun ActionFields(fields: List<RoomActionField>) {
    fields.forEach { field ->
        Column {
            Text(field.label, style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
            Text(field.value, style = MaterialTheme.typography.bodyMedium, color = MeshColors.text)
        }
    }
}

@Composable
private fun ActionResultLine(result: RoomActionResult, places: RelayPlaces, links: RelayLinks) {
    val uriHandler = LocalUriHandler.current
    val url = result.url?.takeIf(::isWebUrl)
    val open: (() -> Unit)? = when {
        url != null -> { { runCatching { uriHandler.openUri(url) } } }
        result.nodeId != null && places.node(result.nodeId) != null -> { { links.openNode(result.nodeId) } }
        else -> null
    }
    val label: @Composable () -> Unit = {
        Text(result.label, style = MaterialTheme.typography.labelLarge, color = MeshColors.text, textDecoration = if (open != null) TextDecoration.Underline else null)
    }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        if (open != null) TapTarget(open) { label() } else label()
        result.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary) }
        result.error?.let { Text("Failed: $it", style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong) }
    }
}

@Composable
private fun RelayActionCard(
    message: RoomMessage,
    action: RoomAction,
    decisions: ActionDecisions,
    deciding: Boolean,
    onDecide: (Boolean) -> Unit,
    places: RelayPlaces,
    links: RelayLinks,
) {
    val standing = actionStanding(message.id, action, decisions)
    val awaiting = standing == ActionStanding.Awaiting
    val undecided = awaiting || standing == ActionStanding.Waiting
    val tone = standingTone(standing)
    var drafted by remember(message.id) { mutableStateOf(false) }
    Surface(
        color = if (awaiting) MeshColors.amber.copy(alpha = 0.10f) else MeshColors.card,
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, if (awaiting) MeshColors.attentionRing else MeshColors.borderSubtle),
        modifier = Modifier.fillMaxWidth().testTag("relay-action-${message.id}"),
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            RelayChip(standing.label, tone.text, tone.fill, tone.border)
            Text(action.summary, style = MaterialTheme.typography.labelLarge, color = MeshColors.text)
            standing.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary) }
            action.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong) }
            action.results.forEach { ActionResultLine(it, places, links) }
            if (action.fields.isNotEmpty()) {
                if (!undecided) {
                    MeshTextButton(onClick = { drafted = !drafted }, quiet = true, contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp)) {
                        Text(if (drafted) "Hide what Companion drafted" else "What Companion drafted", style = MaterialTheme.typography.labelMedium)
                    }
                }
                if (undecided || drafted) ActionFields(action.fields)
            }
            if (awaiting) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                    Button(
                        onClick = { onDecide(true) }, enabled = !deciding, colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small,
                        modifier = Modifier.semantics { contentDescription = "Confirm: ${action.summary}" },
                    ) { Text("Confirm") }
                    OutlinedButton(
                        onClick = { onDecide(false) }, enabled = !deciding, colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small,
                        border = BorderStroke(1.dp, MeshColors.borderDefault),
                        modifier = Modifier.semantics { contentDescription = "Cancel: ${action.summary}" },
                    ) { Text("Cancel") }
                    Text("Nothing changes until you confirm.", style = MaterialTheme.typography.labelSmall, color = MeshColors.secondary)
                }
            }
        }
    }
}

private fun railColor(entry: RelayMessage, places: RelayPlaces): Color = when (entry.message.kind) {
    "user" -> MeshColors.secondary
    "assistant" -> MeshColors.violet
    else -> entry.meshId?.let(places::meshColor) ?: MeshColors.borderStrong
}

@Composable
fun RelayRow(
    row: RelayRowModel,
    state: RelayState,
    decisions: ActionDecisions,
    open: Boolean,
    onToggle: () -> Unit,
    onDecide: (Boolean) -> Unit,
    places: RelayPlaces,
    links: RelayLinks,
) {
    val entry = row.entry
    val message = entry.message
    val icon = relayIconOf(entry)
    val rail = railColor(entry, places)
    val fullMessages = state.view.fullMessages
    Column(
        Modifier.fillMaxWidth()
            .padding(top = if (row.startsRun) 8.dp else 0.dp)
            .background(if (icon == RelayIconKind.Waiting) MeshColors.amber.copy(alpha = 0.10f) else Color.Transparent)
            .drawBehind { drawRect(rail, size = Size(3.dp.toPx(), size.height)) }
            .padding(start = 12.dp, end = 4.dp)
            .testTag("relay-row-${message.id}"),
    ) {
        val time: @Composable () -> Unit = {
            Text(formatTime(message.at), style = MaterialTheme.typography.labelSmall, color = MeshColors.muted)
        }
        if (row.named) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RowSource(entry, places, links, Modifier.weight(1f))
                time()
            }
        }
        Row(Modifier.padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            RelayIcon(icon)
            Box(Modifier.weight(1f)) {
                val issue = entry.issue
                when {
                    message.action != null -> RelayActionCard(message, message.action, decisions, state.deciding, onDecide, places, links)
                    entry.category == "companion" && message.kind != "user" ->
                        if (message.status == "error") Text(message.text, style = MaterialTheme.typography.bodyMedium, color = MeshColors.redStrong)
                        else ChatMessageText(message.text, basePath = null, githubUrl = null, onOpenPath = {}, onBuildmeshLink = { links.openBuildmeshLink(it, entry.meshId) })
                    message.circuit != null -> RunLine(entry, message.circuit, places, links)
                    issue != null -> GitHubLine(issueVerb(entry), issue.number, issue.title, issue.url)
                    message.pr != null -> GitHubLine(pullRequestVerb(entry), message.pr.number, message.pr.title, message.pr.url)
                    entry.category == "needs_you" -> RelayMessageBody(
                        entry, questionWithoutChoices(message), if (entry.resolvedAt == null) "Needs you:" else "Asked:",
                        fullMessages, open, onToggle, places, links,
                    )
                    else -> Column {
                        RelayMessageBody(entry, message.text, "Stopped:".takeIf { entry.category == "failed" }, fullMessages, open, onToggle, places, links)
                        message.receipt?.takeIf { it.isNotEmpty() }?.let {
                            Text(it, style = MaterialTheme.typography.labelSmall, color = MeshColors.amberStrong)
                        }
                    }
                }
            }
            if (!row.named) time()
        }
    }
}
