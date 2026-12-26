package dev.buildmesh.remote

import kotlinx.serialization.json.JsonObject

data class RoutingMesh(val id: Long, val name: String)

data class RoutingNode(val id: Long, val meshId: Long, val name: String)

data class RoutingWorld(val meshes: List<RoutingMesh>, val nodes: List<RoutingNode>)

fun routingWorld(meshes: List<JsonObject>, nodes: List<JsonObject>): RoutingWorld = RoutingWorld(
    meshes = meshes.map { RoutingMesh(it.number("id"), it.text("name")) },
    nodes = nodes.filter { it.text("status") != "archived" && it.text("provider") != "terminal" }
        .map { RoutingNode(it.number("id"), it.number("mesh_id"), it.text("name")) },
)

sealed interface RelayCommand {
    data class Open(val meshId: Long, val nodeId: Long?) : RelayCommand
    data class Channel(val meshId: Long) : RelayCommand
    data class Spawn(val meshId: Long, val prompt: String?) : RelayCommand
    data object Workspace : RelayCommand
    data object Help : RelayCommand
}

sealed interface ComposerRoute {
    data object Empty : ComposerRoute
    data class Companion(val body: String, val mesh: RoutingMesh?) : ComposerRoute {
        val targets: List<RelayTarget> get() = listOfNotNull(mesh?.let { RelayTarget(it.id, null) })
    }
    data class Nodes(val body: String, val labels: List<String>, val targets: List<RelayTarget>) : ComposerRoute
    data class Command(val command: RelayCommand) : ComposerRoute
    data class Error(val message: String) : ComposerRoute
}

val RELAY_COMMANDS: List<Pair<String, String>> = listOf(
    "/open @mesh or /open @mesh/node" to "Open that Mesh or node in Agents",
    "/channel @mesh" to "Open that Mesh's Channel",
    "/spawn @mesh [first prompt]" to "Start a new node in that Mesh",
    "/workspace" to "Switch to Agents",
    "/help" to "List these commands",
)

const val MAX_DIRECT_TARGETS = 32

private data class RelayMention(val start: Int, val end: Int, val mesh: RoutingMesh, val node: RoutingNode?)

private data class MentionScan(val mentions: List<RelayMention>, val unknown: String?)

private val WHITESPACE = Regex("\\s+")
private const val MENTION_END = ",.;:!?)"

private fun endsMention(char: Char?): Boolean = char == null || char.isWhitespace() || char in MENTION_END

private fun <T> matchAt(text: String, at: Int, items: List<T>, nameOf: (T) -> String, after: (Char?) -> Boolean): T? =
    items.sortedByDescending { nameOf(it).length }.firstOrNull { item ->
        val name = nameOf(item)
        name.isNotEmpty() && text.startsWith(name, at, ignoreCase = true) && after(text.getOrNull(at + name.length))
    }

private fun scanMentions(text: String, world: RoutingWorld): MentionScan {
    val mentions = mutableListOf<RelayMention>()
    fun unknownAt(at: Int) = MentionScan(mentions, text.substring(at).takeWhile { !it.isWhitespace() })
    var at = 0
    while (at < text.length) {
        if (text[at] != '@' || (at > 0 && !text[at - 1].isWhitespace())) {
            at += 1
            continue
        }
        val mesh = matchAt(text, at + 1, world.meshes, RoutingMesh::name) { it == '/' || endsMention(it) } ?: return unknownAt(at)
        val afterMesh = at + 1 + mesh.name.length
        if (text.getOrNull(afterMesh) != '/') {
            mentions += RelayMention(at, afterMesh, mesh, null)
            at = afterMesh
            continue
        }
        val node = matchAt(text, afterMesh + 1, world.nodes.filter { it.meshId == mesh.id }, RoutingNode::name, ::endsMention)
            ?: return unknownAt(at)
        val end = afterMesh + 1 + node.name.length
        mentions += RelayMention(at, end, mesh, node)
        at = end
    }
    return MentionScan(mentions, null)
}

private val REPEATED_BLANKS = Regex("[ \\t]{2,}")
private val LINE_EDGES = Regex("^[ \\t,]+|[ \\t]+$", RegexOption.MULTILINE)

private fun withoutMentions(text: String, mentions: List<RelayMention>): String {
    val body = StringBuilder()
    var from = 0
    for (mention in mentions) {
        body.append(text, from, mention.start)
        from = mention.end
    }
    body.append(text, from, text.length)
    return body.toString().replace("\\@", "@").replace(REPEATED_BLANKS, " ").replace(LINE_EDGES, "").trim()
}

private fun unknownMention(word: String) =
    ComposerRoute.Error("No Mesh or node matches $word. Pick one from the list, or write \\@ to send a plain @.")

private fun routeCommand(text: String, world: RoutingWorld): ComposerRoute {
    val words = text.substring(1).split(WHITESPACE)
    val rest = words.drop(1).joinToString(" ")
    val name = words[0].lowercase()
    if (name == "help") return ComposerRoute.Command(RelayCommand.Help)
    if (name == "workspace") return ComposerRoute.Command(RelayCommand.Workspace)
    if (name !in setOf("open", "channel", "spawn")) {
        return ComposerRoute.Error("/${words[0]} is not a Relay command. Type /help to list them.")
    }
    val (mentions, unknown) = scanMentions(rest, world)
    if (unknown != null) return unknownMention(unknown)
    if (mentions.size != 1) {
        return ComposerRoute.Error("/$name needs exactly one target, for example /$name @${world.meshes.firstOrNull()?.name ?: "mesh"}.")
    }
    val target = mentions.single()
    if (name == "open") return ComposerRoute.Command(RelayCommand.Open(target.mesh.id, target.node?.id))
    if (target.node != null) {
        return ComposerRoute.Error("/$name takes a Mesh, for example /$name @${target.mesh.name}.")
    }
    if (name == "channel") return ComposerRoute.Command(RelayCommand.Channel(target.mesh.id))
    return ComposerRoute.Command(RelayCommand.Spawn(target.mesh.id, withoutMentions(rest, mentions).ifEmpty { null }))
}

fun routeComposer(text: String, world: RoutingWorld): ComposerRoute {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return ComposerRoute.Empty
    if (trimmed.startsWith("/")) return routeCommand(trimmed, world)
    val (mentions, unknown) = scanMentions(text, world)
    if (unknown != null) return unknownMention(unknown)
    val body = withoutMentions(text, mentions)
    if (body.isEmpty()) return ComposerRoute.Error("Write a message after the mention.")
    val named = mentions.mapNotNull { mention -> mention.node?.let { mention.mesh to it } }.distinctBy { it.second.id }
    val meshes = mentions.filter { it.node == null }.map { it.mesh }.distinctBy { it.id }
    return when {
        named.isNotEmpty() && meshes.isNotEmpty() ->
            ComposerRoute.Error("Address nodes (@mesh/node) or one Mesh (@mesh) in a message, not both.")
        named.size > MAX_DIRECT_TARGETS ->
            ComposerRoute.Error("A direct message reaches at most $MAX_DIRECT_TARGETS nodes. Ask Companion to message a larger group.")
        named.isNotEmpty() -> ComposerRoute.Nodes(
            body = body,
            labels = named.map { (mesh, node) -> "${mesh.name} / ${node.name}" },
            targets = named.map { (mesh, node) -> RelayTarget(mesh.id, node.id) },
        )
        meshes.size > 1 ->
            ComposerRoute.Error("Companion works in one Mesh at a time when you name one. Send without a mention to ask across every Mesh.")
        else -> ComposerRoute.Companion(body, meshes.firstOrNull())
    }
}

fun composerHint(route: ComposerRoute): String = when (route) {
    ComposerRoute.Empty -> ""
    is ComposerRoute.Companion -> route.mesh?.let { "Asks Companion in ${it.name}" } ?: "Asks Companion across every Mesh"
    is ComposerRoute.Nodes -> "Sends directly to ${route.labels.joinToString(", ")}"
    is ComposerRoute.Command -> "Runs a command without Companion"
    is ComposerRoute.Error -> route.message
}

data class MentionOption(val label: String, val insert: String, val meshId: Long, val nodeId: Long?)

private data class RankedOption(val option: MentionOption, val rank: Int)

private fun rankOf(name: String, needle: String): Int? = when {
    needle.isEmpty() -> 1
    name.startsWith(needle, ignoreCase = true) -> 0
    name.contains(needle, ignoreCase = true) -> 2
    else -> null
}

fun mentionOptions(query: String, world: RoutingWorld, limit: Int = 8): List<MentionOption> {
    val slash = query.indexOf('/')
    val ranked = mutableListOf<RankedOption>()
    if (slash == -1) {
        for (mesh in world.meshes) {
            val rank = rankOf(mesh.name, query) ?: continue
            ranked += RankedOption(MentionOption(mesh.name, "@${mesh.name}", mesh.id, null), rank)
        }
    }
    if (slash != -1 || query.isNotEmpty()) {
        val meshQuery = if (slash == -1) "" else query.substring(0, slash)
        val meshes = world.meshes.filter { it.name.startsWith(meshQuery, ignoreCase = true) }.associateBy { it.id }
        for (node in world.nodes) {
            val mesh = meshes[node.meshId] ?: continue
            val rank = rankOf(node.name, query.substring(slash + 1)) ?: continue
            ranked += RankedOption(
                MentionOption("${mesh.name} / ${node.name}", "@${mesh.name}/${node.name}", mesh.id, node.id),
                if (slash == -1) rank + 3 else rank,
            )
        }
    }
    return ranked.sortedBy { it.rank }.take(limit).map { it.option }
}

private val LEADING_AT = Regex("(^|\\s)@")

fun escapeDraft(text: String): String = text.replace(LEADING_AT) { "${it.groupValues[1]}\\@" }

fun answerDraft(card: RollupCard, choice: String): String {
    val mention = if (card.nodeId == null) "@${card.meshName}" else "@${card.meshName}/${card.nodeName}"
    return "$mention ${escapeDraft(choice)}"
}

fun diagnosisDraft(card: RollupCard): String {
    val subject = if (card.nodeId == null) card.nodeName else "${card.meshName} / ${card.nodeName}"
    return "@${card.meshName} Diagnose why $subject has stalled and say what you would do next."
}
