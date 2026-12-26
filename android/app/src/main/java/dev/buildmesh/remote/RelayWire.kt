package dev.buildmesh.remote

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

data class RelayIssue(val number: Long, val url: String, val title: String, val stateReason: String?)

data class RelayMessage(
    val seq: Long,
    val category: String,
    val meshId: Long?,
    val resolvedAt: Long?,
    val issue: RelayIssue?,
    val message: RoomMessage,
)

data class RelayStreamPage(val messages: List<RelayMessage>, val latestSeq: Long)

data class RollupCard(
    val key: String,
    val meshId: Long,
    val meshName: String,
    val nodeId: Long?,
    val nodeName: String,
    val runId: Long?,
    val signal: String,
    val text: String,
    val choices: List<String>,
    val sinceMs: Long,
)

data class RollupWork(
    val key: String,
    val meshId: Long,
    val meshName: String,
    val nodeId: Long?,
    val runId: Long?,
    val name: String,
    val status: String,
    val text: String,
    val sinceMs: Long,
)

data class FleetRollup(
    val generatedAt: Long,
    val needsYou: List<RollupCard>,
    val stalled: List<RollupCard>,
    val working: List<RollupWork>,
)

data class RelayTarget(val meshId: Long, val nodeId: Long?)

private fun JsonObject.requiredObjects(key: String): List<JsonObject> =
    (this[key] as? JsonArray ?: unexpectedResponse("Relay")).map { it.obj() }

private fun JsonObject.requiredNumber(key: String): Long = wireNumber(key) ?: unexpectedResponse("Relay")

private fun readRelayMessage(obj: JsonObject): RelayMessage = RelayMessage(
    seq = obj.requiredNumber("seq"),
    category = obj.text("category"),
    meshId = obj.wireNumber("meshId"),
    resolvedAt = obj.wireNumber("resolvedAt"),
    issue = obj.objectAt("issue")?.let {
        RelayIssue(it.number("number"), it.text("url"), it.text("title"), it.wireText("stateReason"))
    },
    message = readRoomMessage(obj.objectAt("message") ?: unexpectedResponse("Relay")),
)

fun readRelayStream(response: JsonElement): RelayStreamPage {
    val obj = response.obj()
    return RelayStreamPage(obj.requiredObjects("messages").map(::readRelayMessage), obj.requiredNumber("latestSeq"))
}

private fun readRollupCard(obj: JsonObject): RollupCard = RollupCard(
    key = obj.text("key"),
    meshId = obj.number("meshId"),
    meshName = obj.text("meshName"),
    nodeId = obj.wireNumber("nodeId"),
    nodeName = obj.text("nodeName"),
    runId = obj.wireNumber("runId"),
    signal = obj.text("signal"),
    text = obj.text("text"),
    choices = obj.stringList("choices"),
    sinceMs = obj.number("sinceMs"),
)

private fun readRollupWork(obj: JsonObject): RollupWork = RollupWork(
    key = obj.text("key"),
    meshId = obj.number("meshId"),
    meshName = obj.text("meshName"),
    nodeId = obj.wireNumber("nodeId"),
    runId = obj.wireNumber("runId"),
    name = obj.text("name"),
    status = obj.text("status"),
    text = obj.text("text"),
    sinceMs = obj.number("sinceMs"),
)

fun readFleetRollup(response: JsonElement): FleetRollup {
    val obj = response.obj()
    return FleetRollup(
        generatedAt = obj.requiredNumber("generatedAt"),
        needsYou = obj.requiredObjects("needsYou").map(::readRollupCard),
        stalled = obj.requiredObjects("stalled").map(::readRollupCard),
        working = obj.requiredObjects("working").map(::readRollupWork),
    )
}

fun readChannelCursors(response: JsonElement): Map<Long, Long> =
    response.obj().requiredObjects("meshes").associate { it.number("meshId") to it.number("readAt") }

fun relaySendBody(text: String, targets: List<RelayTarget>): JsonObject = buildJsonObject {
    put("text", text)
    putJsonArray("targets") {
        targets.forEach { target ->
            addJsonObject {
                put("kind", if (target.nodeId == null) "mesh" else "node")
                put("meshId", target.meshId)
                target.nodeId?.let { put("nodeId", it) }
            }
        }
    }
}

fun relayReadBody(readAt: Long, meshId: Long?): JsonObject = buildJsonObject {
    put("read_at", readAt)
    meshId?.let { put("mesh_id", it) }
}
