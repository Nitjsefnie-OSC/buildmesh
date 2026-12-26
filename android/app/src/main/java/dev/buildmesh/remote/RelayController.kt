package dev.buildmesh.remote

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class RelayView(
    val kinds: Set<RelayKind> = emptySet(),
    val meshFilter: Long? = null,
    val fullMessages: Boolean = false,
    val workingOpen: Boolean = false,
)

data class RelayState(
    val messages: List<RelayMessage> = emptyList(),
    val latestSeq: Long = 0L,
    val loaded: Boolean = false,
    val streamError: String = "",
    val rollup: FleetRollup? = null,
    val rollupReadAt: Long = 0L,
    val rollupError: String = "",
    val view: RelayView = RelayView(),
    val draft: String = "",
    val draftRevision: Int = 0,
    val sending: Boolean = false,
    val composerError: String = "",
    val composerNotice: String = "",
    val busyPrompt: Boolean = false,
    val task: JsonObject? = null,
    val deciding: Boolean = false,
) {
    val needsYou: Int get() = rollup?.needsYou?.size ?: 0
    val companionBusy: Boolean get() = companionRunning(task)

    fun desktopNow(phoneNow: Long): Long = rollup?.let { it.generatedAt + maxOf(0L, phoneNow - rollupReadAt) } ?: phoneNow

    fun decisions(): ActionDecisions {
        val active = task?.takeIf(::companionRunning)?.text("id")
        val awaiting = active?.takeIf { task.text("confirmation").isNotEmpty() }
        return ActionDecisions(
            activeTaskId = active,
            awaitingTaskId = awaiting,
            awaitingMessageId = awaiting?.let { id -> messages.lastOrNull { it.message.action?.taskId == id }?.message?.id },
        )
    }
}

interface RelayPreferences {
    fun relayPreference(key: String): String
    fun saveRelayPreference(key: String, value: String)
}

private const val VIEW_KEY = "relay-view"
private const val DRAFT_KEY = "relay-draft"
private const val REFRESH_DELAY_MS = 150L
private const val COMPANION_STOP_MS = 10_000L
private const val STILL_STOPPING = "Companion is still stopping its last task. Send again in a moment."
private const val RELAY_UNAVAILABLE = "This desktop does not offer Relay yet. Update Buildmesh on the desktop."

private fun encodeView(view: RelayView): String = buildJsonObject {
    put("kinds", JsonArray(view.kinds.map { JsonPrimitive(it.id) }))
    view.meshFilter?.let { put("meshFilter", it) }
    put("fullMessages", view.fullMessages)
    put("workingOpen", view.workingOpen)
}.toString()

private fun decodeView(saved: String): RelayView {
    val obj = runCatching { Json.parseToJsonElement(saved) }.getOrNull() as? JsonObject ?: return RelayView()
    val kinds = obj.stringList("kinds")
    return RelayView(
        kinds = RelayKind.entries.filter { it.id in kinds }.toSet(),
        meshFilter = obj.wireNumber("meshFilter"),
        fullMessages = obj.flag("fullMessages"),
        workingOpen = obj.flag("workingOpen"),
    )
}

class RelayController(
    scope: CoroutineScope,
    private val backend: () -> RelayBackend?,
    private val preferences: RelayPreferences,
    private val onRejected: () -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val work = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
    private val mutableState = MutableStateFlow(RelayState())
    val state = mutableState.asStateFlow()

    private var streamJob: Job? = null
    private var streamStale = false
    private var streamWhole = false
    private var rollupTimer: Job? = null
    private var cursorTimer: Job? = null
    private var confirmedReads: Map<Long?, Long> = emptyMap()
    private var wantedReads: Map<Long?, Long> = emptyMap()
    private var readJobs: Map<Long?, Job> = emptyMap()
    private var taskChanges = 0

    fun restore() {
        work.coroutineContext.cancelChildren()
        streamJob = null
        streamWhole = false
        rollupTimer = null
        cursorTimer = null
        confirmedReads = emptyMap()
        wantedReads = emptyMap()
        readJobs = emptyMap()
        val draft = preferences.relayPreference(DRAFT_KEY)
        mutableState.update {
            RelayState(view = decodeView(preferences.relayPreference(VIEW_KEY)), draft = draft, draftRevision = it.draftRevision + 1)
        }
    }

    fun load() {
        streamWhole = true
        refreshStream()
        work.launch { refreshRollup() }
        work.launch { refreshCursors() }
        work.launch { refreshTask() }
        wantedReads.keys.forEach(::sendRead)
    }

    fun onEvent(event: FeedEvent) {
        when (event) {
            is FeedEvent.RelayUpdated -> {
                if (event.seq > state.value.latestSeq) refreshStream()
                scheduleRollup()
            }
            FeedEvent.RelayRollupUpdated -> scheduleRollup()
            is FeedEvent.RelayReadUpdated -> {
                confirmRead(event.meshId, event.readAt)
                scheduleCursors()
            }
            FeedEvent.Resync -> load()
            is FeedEvent.CompanionUpdated -> adopt(event.task)
            else -> Unit
        }
    }

    private suspend fun attempt(failed: (String) -> Unit, block: suspend (RelayBackend) -> Unit): Boolean {
        val client = backend() ?: return false
        try {
            block(client)
            return true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.sessionRejected) onRejected()
            else failed(friendlyError(e))
            return false
        }
    }

    private suspend fun attemptRelay(failed: (String) -> Unit, block: suspend (RelayBackend) -> Unit): Boolean =
        attempt(failed) { client ->
            try {
                block(client)
            } catch (e: ApiException) {
                throw if (e.status == 404) IllegalStateException(RELAY_UNAVAILABLE) else e
            }
        }

    private fun refreshStream(): Job {
        streamJob?.takeIf { it.isActive }?.let {
            streamStale = true
            return it
        }
        return work.launch {
            var whole = streamWhole
            val read = attemptRelay({ message -> mutableState.update { it.copy(streamError = message, loaded = true) } }) { client ->
                do {
                    streamStale = false
                    whole = streamWhole || state.value.latestSeq == 0L
                    streamWhole = false
                    val page = client.relayStream(if (whole) 0L else state.value.latestSeq)
                    if (!whole && page.latestSeq < state.value.latestSeq) {
                        streamWhole = true
                        streamStale = true
                        continue
                    }
                    mutableState.update { current ->
                        val held = if (whole) emptyList() else current.messages
                        current.copy(
                            messages = mergeRelayMessages(held, page.messages),
                            latestSeq = maxOf(page.latestSeq, page.messages.maxOfOrNull { it.seq } ?: 0L),
                            loaded = true,
                            streamError = "",
                        )
                    }
                } while (streamStale)
            }
            if (!read) streamWhole = streamWhole || whole
        }.also { streamJob = it }
    }

    private suspend fun refreshRollup() {
        attemptRelay({ message -> mutableState.update { it.copy(rollupError = message) } }) { client ->
            val rollup = client.relayRollup()
            mutableState.update { current ->
                if (current.rollup != null && current.rollup.generatedAt > rollup.generatedAt) current
                else current.copy(rollup = rollup, rollupReadAt = clock(), rollupError = "")
            }
        }
    }

    private suspend fun refreshCursors() {
        attempt({}) { client -> client.channelCursors().forEach { (meshId, readAt) -> confirmRead(meshId, readAt) } }
    }

    private suspend fun refreshTask() {
        val changes = taskChanges
        attempt({}) { client ->
            val task = client.companionTask()
            if (changes == taskChanges) replaceTask(task) else adopt(task)
        }
    }

    private fun replaceTask(task: JsonObject?) = mutableState.update {
        it.copy(task = task, busyPrompt = it.busyPrompt && companionRunning(task))
    }

    private fun adopt(task: JsonObject?) {
        taskChanges += 1
        replaceTask(adoptTask(state.value.task, task))
    }

    private fun scheduleRollup() {
        if (rollupTimer?.isActive == true) return
        rollupTimer = work.launch {
            delay(REFRESH_DELAY_MS)
            rollupTimer = null
            refreshRollup()
        }
    }

    private fun scheduleCursors() {
        if (cursorTimer?.isActive == true) return
        cursorTimer = work.launch {
            delay(REFRESH_DELAY_MS)
            cursorTimer = null
            refreshCursors()
        }
    }

    private fun readAt(scope: Long?): Long = confirmedReads[scope] ?: 0L

    private fun confirmRead(scope: Long?, readAt: Long) {
        if (readAt > readAt(scope)) confirmedReads = confirmedReads + (scope to readAt)
    }

    private fun wantRead(scope: Long?, readAt: Long) {
        wantedReads = wantedReads + (scope to maxOf(readAt, wantedReads[scope] ?: 0L))
        sendRead(scope)
    }

    private fun sendRead(scope: Long?) {
        if (readJobs[scope]?.isActive == true) return
        readJobs = readJobs + (scope to work.launch {
            while (true) {
                val wanted = wantedReads[scope]?.takeIf { it > readAt(scope) } ?: break
                if (!attempt({}) { it.markRead(wanted, scope) }) break
                confirmRead(scope, wanted)
            }
        })
    }

    fun channelReadAt(meshId: Long): Long = readAt(meshId)

    fun markChannelRead(meshId: Long, readAt: Long) {
        if (readAt > channelReadAt(meshId)) wantRead(meshId, readAt)
    }

    fun markRelayRead() {
        val newest = state.value.messages.lastOrNull()?.message?.at ?: return
        val now = if (state.value.rollup == null) newest else state.value.desktopNow(clock())
        if (newest > readAt(null)) wantRead(null, maxOf(newest, now))
    }

    private fun setView(view: RelayView) {
        mutableState.update { it.copy(view = view) }
        preferences.saveRelayPreference(VIEW_KEY, encodeView(view))
    }

    fun toggleKind(kind: RelayKind) {
        val kinds = state.value.view.kinds
        val next = if (kind in kinds) kinds - kind else kinds + kind
        setView(state.value.view.copy(kinds = if (next.size == RelayKind.entries.size) emptySet() else next))
    }

    fun showAllKinds() = setView(state.value.view.copy(kinds = emptySet()))

    fun showEverything() = setView(state.value.view.copy(kinds = emptySet(), meshFilter = null))

    fun filterMesh(meshId: Long?) = setView(state.value.view.copy(meshFilter = meshId))

    fun setFullMessages(full: Boolean) = setView(state.value.view.copy(fullMessages = full))

    fun toggleWorking() = setView(state.value.view.copy(workingOpen = !state.value.view.workingOpen))

    fun editDraft(text: String) {
        mutableState.update { it.copy(draft = text, composerError = "", composerNotice = "") }
        preferences.saveRelayPreference(DRAFT_KEY, text)
    }

    fun writeDraft(text: String) {
        editDraft(text)
        mutableState.update { it.copy(draftRevision = it.draftRevision + 1) }
    }

    fun keepWaiting() = mutableState.update { it.copy(busyPrompt = false) }

    private fun composerFailed(message: String) = mutableState.update { it.copy(composerError = message, composerNotice = "") }

    fun cancelCompanion() = decide { client, task -> client.cancelCompanion(task.text("id")) }

    fun respondCompanion(approved: Boolean) = decide { client, task ->
        client.respondCompanion(task.text("id"), task.number("revision"), approved)
    }

    private fun decide(block: suspend (RelayBackend, JsonObject) -> Unit) {
        val task = state.value.task?.takeIf(::companionRunning) ?: return
        if (state.value.deciding) return
        mutableState.update { it.copy(deciding = true, composerError = "") }
        work.launch {
            try {
                attempt(::composerFailed) { client -> block(client, task) }
                refreshTask()
            } finally {
                mutableState.update { it.copy(deciding = false) }
            }
        }
    }

    fun send(world: RoutingWorld, cancelRunning: Boolean = false, runCommand: (RelayCommand) -> String) {
        val current = state.value
        if (current.sending) return
        when (val route = routeComposer(current.draft, world)) {
            ComposerRoute.Empty -> keepWaiting()
            is ComposerRoute.Error -> {
                keepWaiting()
                composerFailed(route.message)
            }
            is ComposerRoute.Command -> command(route.command, current.draft, runCommand)
            is ComposerRoute.Nodes -> deliver { sendTo(route.body, route.targets, direct = true) }
            is ComposerRoute.Companion -> when {
                !current.companionBusy -> deliver { sendTo(route.body, route.targets, direct = false) }
                !cancelRunning -> mutableState.update { it.copy(busyPrompt = true) }
                else -> deliver { if (stopCompanion()) sendTo(route.body, route.targets, direct = false) }
            }
        }
    }

    private fun command(command: RelayCommand, draft: String, run: (RelayCommand) -> String) {
        keepWaiting()
        writeDraft("")
        try {
            val notice = run(command)
            mutableState.update { it.copy(composerNotice = notice) }
        } catch (e: IllegalStateException) {
            writeDraft(draft)
            composerFailed(friendlyError(e))
        }
    }

    private fun deliver(block: suspend () -> Unit) {
        mutableState.update { it.copy(sending = true, busyPrompt = false, composerError = "", composerNotice = "") }
        work.launch {
            try {
                block()
            } finally {
                mutableState.update { it.copy(sending = false) }
            }
        }
    }

    private suspend fun stopCompanion(): Boolean {
        val task = state.value.task?.takeIf(::companionRunning) ?: return true
        var refused = ""
        attempt({ refused = it }) { it.cancelCompanion(task.text("id")) }
        refreshTask()
        if (refused.isNotEmpty() && state.value.companionBusy) {
            composerFailed(refused)
            return false
        }
        val stopped = withTimeoutOrNull(COMPANION_STOP_MS) { state.first { !it.companionBusy } } != null
        if (!stopped) composerFailed(STILL_STOPPING)
        return stopped
    }

    private suspend fun sendTo(text: String, targets: List<RelayTarget>, direct: Boolean) {
        attempt(::composerFailed) { client ->
            val outcome = client.sendRelay(text, targets)
            outcome.companionTask?.let(::adopt)
            val delivered = targets.size - outcome.failures.size
            if (outcome.failures.isEmpty()) {
                writeDraft("")
                showSent()
            } else {
                val failed = outcome.failures.joinToString("\n") { "${it.target}: ${it.message}" }
                composerFailed(if (direct && delivered > 0) "Delivered to $delivered of ${targets.size}. Not delivered:\n$failed" else failed)
                if (delivered > 0) showSent()
            }
            refreshStream()
        }
    }

    private fun showSent() {
        val view = state.value.view
        val kinds = if (RelayKind.Messages in view.kinds) view.kinds else emptySet()
        setView(view.copy(kinds = kinds, meshFilter = null))
    }
}
