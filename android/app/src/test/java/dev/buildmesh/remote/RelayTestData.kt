package dev.buildmesh.remote

fun roomMessage(id: String, at: Long, text: String = "Report $id", kind: String = "node", nodeId: Long? = null) = RoomMessage(
    id = id, author = "fix-login", kind = kind, text = text, at = at, nodeId = nodeId, recipient = null, recipientNodeId = null,
    receipt = null, event = null, status = null, choices = emptyList(), requestKey = null, pr = null, circuit = null,
)

fun relayEntry(
    id: String,
    seq: Long,
    at: Long,
    category: String = "pr_merged",
    resolvedAt: Long? = null,
    meshId: Long? = 1,
    message: RoomMessage = roomMessage(id, at),
) = RelayMessage(seq, category, meshId, resolvedAt, null, message)
