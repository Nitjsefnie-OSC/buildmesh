package dev.buildmesh.remote

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

fun providerForNode(node: JsonObject, providers: List<JsonObject>): JsonObject? {
    val configuration = node.objectAt("launch_configuration")
    val harness = configuration?.objectAt("resolved")?.objectAt("harness")
    val ids = listOf(
        node.text("provider"),
        configuration?.text("spawn_option_id").orEmpty(),
        configuration?.text("id").orEmpty(),
        harness?.text("id").orEmpty(),
        harness?.text("harness").orEmpty(),
    ).filter { it.isNotEmpty() }
    for (id in ids) {
        providers.firstOrNull { it.text("id") == id }?.let { return it }
    }
    for (id in ids) {
        providers.firstOrNull { it.text("harness_id") == id && it.objectAt("configuration") == null }?.let { return it }
    }
    return null
}

fun supportsResumeForNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    providerForNode(node, providers)?.objectAt("capabilities")?.flag("supports_resume") == true

private fun listedWithoutProcess(node: JsonObject): Boolean =
    (node["process_running"] as? JsonPrimitive)?.booleanOrNull == false

fun processHasEnded(node: JsonObject): Boolean {
    val lifecycle = node.objectAt("lifecycle")
    val reportedEnd = lifecycle != null && lifecycle.text("status") == "idle" &&
        lifecycle.text("kind") in setOf("session_exited", "process_idle")
    return node.text("status") == "idle" && (listedWithoutProcess(node) || reportedEnd)
}

private fun isStarting(node: JsonObject): Boolean = node.text("status") in setOf("pending", "spawning")

fun terminalHasNoProcess(node: JsonObject?): Boolean {
    if (node == null) return false
    val stopped = node.text("status") in setOf("suspended", "error", "lost")
    return processHasEnded(node) || (stopped || isStarting(node)) && listedWithoutProcess(node)
}

fun terminalTakesInput(connected: Boolean, node: JsonObject?): Boolean = connected && !terminalHasNoProcess(node)

fun acceptsReply(node: JsonObject): Boolean =
    node.text("status") in setOf("idle", "ready", "awaiting_input") && !processHasEnded(node)

fun replyUnavailableText(node: JsonObject, providers: List<JsonObject>): String = when {
    !processHasEnded(node) -> "Available when Ready"
    canResumeNode(node, providers) -> "Resume the agent to reply"
    canRestartNode(node, providers) -> "Restart the agent to reply"
    else -> "Start it on the desktop"
}

fun noProcessText(node: JsonObject, providers: List<JsonObject>, providersLoaded: Boolean): String {
    if (isStarting(node)) return "This agent's process is not running yet."
    val offersControl = canResumeNode(node, providers) || canRestartNode(node, providers)
    return "This agent's process is not running." + if (providersLoaded && !offersControl) " Start it on the desktop." else ""
}

private fun hasCapturedSession(node: JsonObject): Boolean = node.text("cli_session_id").isNotBlank()

fun canRestartNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    (node.text("status") == "error" || node.text("status") == "idle" && !hasCapturedSession(node)) &&
        supportsResumeForNode(node, providers)

fun canResumeNode(node: JsonObject, providers: List<JsonObject>): Boolean =
    node.text("status") in setOf("suspended", "idle") &&
        hasCapturedSession(node) &&
        supportsResumeForNode(node, providers)
