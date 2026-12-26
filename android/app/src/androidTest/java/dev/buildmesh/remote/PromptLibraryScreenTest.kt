package dev.buildmesh.remote

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class PromptLibraryScreenTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val mesh = MobileWireFixtures.array("meshes").first().jsonObject
    private val providers = MobileWireFixtures.array("providers").map { it.jsonObject }
    private val library = MobileWireFixtures.raw("saved_prompts")
    private val review = "Review changes"

    private var opened = 0L
    private var customised = ""
    private var visible by mutableStateOf(true)
    private val restoration = StateRestorationTester(compose)

    private fun withLibrary(write: (RecordedRequest) -> MockResponse, body: (BuildmeshViewModel, ConcurrentLinkedQueue<RecordedRequest>) -> Unit) {
        val app = ApplicationProvider.getApplicationContext<Application>()
        app.getSharedPreferences("drafts", 0).edit().clear().commit()
        val store = SessionStore(app)
        store.clear()
        MockWebServer().use { server ->
            val writes = ConcurrentLinkedQueue<RecordedRequest>()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/session" -> MockResponse().setResponseCode(204)
                    "/api/prompts" -> MockResponse().setBody(library)
                    else -> { writes.add(request); write(request) }
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            store.save(DeviceSession(server.url("/").toString(), null, "bm_session=test; Path=/; HttpOnly"))
            lateinit var vm: BuildmeshViewModel
            compose.runOnUiThread { vm = BuildmeshViewModel(app) }
            try {
                compose.waitUntil(10000) { !vm.state.value.restoring }
                restoration.setContent { BuildmeshTheme {
                    val state by vm.state.collectAsState()
                    if (visible) vm.api?.let {
                        PromptsScreen(it, state.copy(meshes = listOf(mesh), providers = providers), vm, mesh.number("id"), {},
                            customise = { text -> customised = text }, openNode = { id -> opened = id })
                    }
                } }
                compose.waitUntil(10000) { compose.onAllNodesWithText(review).fetchSemanticsNodes().isNotEmpty() }
                body(vm, writes)
            } finally { compose.runOnUiThread { vm.forget() } }
        }
    }

    private fun RecordedRequest.json() = Json.parseToJsonElement(body.clone().readUtf8()).obj()
    private fun scrollTo(matcher: SemanticsMatcher) = compose.onNode(hasScrollToNodeAction()).performScrollToNode(matcher)
    private fun act(prompt: String, action: String) {
        scrollTo(hasContentDescription("Actions for $prompt"))
        compose.onNodeWithContentDescription("Actions for $prompt").performClick()
        compose.onNodeWithText(action).performClick()
    }

    @Test fun aPromptStartsAnAgentAndARetryKeepsItsOperationKey() {
        var attempts = 0
        withLibrary({
            if (++attempts == 1) MockResponse().setResponseCode(503).setBody("""{"error":"Try again"}""")
            else MockResponse().setBody(MobileWireFixtures.raw("create_node_outcome_active"))
        }) { vm, writes ->
            val spawn = hasContentDescription("Start “$review” with", substring = true)
            scrollTo(spawn)
            compose.onNode(spawn).performClick()
            compose.waitUntil(10000) { vm.state.value.error == "Try again" && !vm.state.value.busy }
            assertEquals(0L, opened)
            compose.onNode(spawn).performClick()
            compose.waitUntil(10000) { opened == 17L && !vm.state.value.busy }
            val bodies = writes.map { assertEquals("/api/nodes/create", it.path); it.json() }
            assertEquals(2, bodies.size)
            assertEquals(1, bodies.map { it.text("operation_key") }.distinct().size)
            val expected = JsonObject(MobileWireFixtures.obj("create_node_request_mesh_default") +
                ("operation_key" to JsonPrimitive(bodies[0].text("operation_key"))) +
                ("prompt" to JsonPrimitive("Review the current changes and report issues.")))
            bodies.forEach { assertEquals(expected, it) }
        }
    }

    @Test fun aRetryAfterLeavingTheScreenReusesTheKeyUntilTheDesktopAcknowledges() {
        var attempts = 0
        withLibrary({
            if (++attempts == 1) MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
            else MockResponse().setBody(MobileWireFixtures.raw("create_node_outcome_active"))
        }) { vm, writes ->
            val spawn = hasContentDescription("Start “$review” with", substring = true)
            fun start() { scrollTo(spawn); compose.onNode(spawn).performClick() }
            start()
            compose.waitUntil(10000) { vm.state.value.error.isNotEmpty() && !vm.state.value.busy }
            compose.runOnIdle { visible = false }
            compose.waitForIdle()
            compose.runOnIdle { visible = true }
            compose.waitUntil(10000) { compose.onAllNodesWithText(review).fetchSemanticsNodes().isNotEmpty() }
            start()
            compose.waitUntil(10000) { opened == 17L && !vm.state.value.busy }
            opened = 0L
            start()
            compose.waitUntil(10000) { opened == 17L && !vm.state.value.busy }
            val keys = writes.map { it.json().text("operation_key") }
            assertEquals(3, keys.size)
            assertEquals(keys[0], keys[1])
            assertNotEquals(keys[1], keys[2])
        }
    }

    private fun recreateDuring(answer: MockResponse, press: () -> Unit, check: (BuildmeshViewModel, Collection<RecordedRequest>) -> Unit) {
        val release = CountDownLatch(1)
        withLibrary({ release.await(20, TimeUnit.SECONDS); answer }) { vm, writes ->
            press()
            compose.waitUntil(10000) { writes.size == 1 }
            restoration.emulateSavedInstanceStateRestore()
            release.countDown()
            compose.waitUntil(10000) { !vm.state.value.busy }
            check(vm, writes)
        }
    }
    private fun saveNotes() {
        compose.onNodeWithText("New prompt").performClick()
        compose.onNodeWithText("Title").performTextInput("Release notes")
        compose.onNodeWithText("Prompt").performTextInput("Draft them")
        compose.onNodeWithText("Save prompt").performClick()
    }

    @Test fun aSaveThatLandsAfterRecreationClosesTheEditor() = recreateDuring(
        MockResponse().setBody("""{"id":"prompt-new","name":"Release notes","body":"Draft them"}"""), ::saveNotes) { _, writes ->
        compose.waitUntil(10000) { compose.onAllNodesWithText("Save prompt").fetchSemanticsNodes().isEmpty() }
        assertEquals(1, writes.size)
    }

    @Test fun aSaveRefusedAfterRecreationShowsTheReasonAndKeepsTheText() = recreateDuring(
        MockResponse().setResponseCode(400).setBody("""{"error":"The desktop refused"}"""), ::saveNotes) { _, _ ->
        compose.waitUntil(10000) { compose.onAllNodesWithText("The desktop refused").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Draft them").assertExists()
    }

    @Test fun anAgentStartedDuringRecreationStillOpens() = recreateDuring(
        MockResponse().setBody(MobileWireFixtures.raw("create_node_outcome_active")), {
            val spawn = hasContentDescription("Start “$review” with", substring = true)
            scrollTo(spawn)
            compose.onNode(spawn).performClick()
        }) { _, writes ->
        compose.waitUntil(10000) { opened == 17L }
        assertEquals(1, writes.size)
    }

    @Test fun aBuiltInPromptStartsWithAChosenConfigurationAndCannotBeEdited() {
        val builtIn = BUILT_IN_PROMPTS.first()
        withLibrary({ MockResponse().setBody(MobileWireFixtures.raw("create_node_outcome_active")) }) { vm, writes ->
            scrollTo(hasContentDescription("Actions for ${builtIn.name}"))
            compose.onNodeWithContentDescription("Actions for ${builtIn.name}").performClick()
            compose.onNodeWithText("Duplicate").assertExists()
            compose.onNodeWithText("Edit saved prompt").assertDoesNotExist()
            compose.onNodeWithText("Delete prompt").assertDoesNotExist()
            compose.onNodeWithText("Customise in Capture").performClick()
            compose.runOnIdle { assertEquals(builtIn.body, customised) }
            compose.onNodeWithContentDescription("Choose how to start “${builtIn.name}”").performClick()
            compose.onNodeWithText("Saved agent").performClick()
            compose.waitUntil(10000) { opened == 17L && !vm.state.value.busy }
            val body = writes.single().json()
            assertEquals(builtIn.body, body.text("prompt"))
            assertEquals(MobileWireFixtures.obj("create_node_request_saved_configuration").text("configuration_id"), body.text("configuration_id"))
        }
    }

    @Test fun aRefusedSaveKeepsTheTextAndAnAcknowledgedOneJoinsTheList() {
        var attempts = 0
        withLibrary({
            if (++attempts == 1) MockResponse().setResponseCode(400).setBody("""{"error":"The desktop refused"}""")
            else MockResponse().setBody("""{"id":"prompt-new","name":"Release notes","body":"Draft them"}""")
        }) { vm, writes ->
            compose.onNodeWithText("New prompt").performClick()
            compose.onNodeWithText("Save prompt").assertIsNotEnabled()
            compose.onNodeWithText("Title").performTextInput("Release notes")
            compose.onNodeWithText("Prompt").performTextInput("Draft them")
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { compose.onAllNodesWithText("The desktop refused").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText("Draft them").assertExists()
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { !vm.state.value.busy && compose.onAllNodesWithText("Save prompt").fetchSemanticsNodes().isEmpty() }
            writes.forEach {
                assertEquals("/api/prompts/save", it.path)
                assertEquals(savePromptBody(null, "Release notes", "Draft them"), it.json())
            }
            assertEquals(2, writes.size)
        }
    }

    @Test fun aRetryAfterALostAnswerDoesNotSaveTheSamePromptTwice() {
        withLibrary({ MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST) }) { vm, writes ->
            compose.onNodeWithText("New prompt").performClick()
            compose.onNodeWithText("Title").performTextInput(review)
            compose.onNodeWithText("Prompt").performTextInput("Review the current changes and report issues.")
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { compose.onAllNodesWithText("Cannot reach the desktop", substring = true).fetchSemanticsNodes().isNotEmpty() && !vm.state.value.busy }
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { vm.state.value.notice == "Prompt saved" }
            assertEquals(1, writes.size)
        }
    }

    private fun savesTwice(first: MockResponse, title: String, titleOnRetry: String) {
        var attempts = 0
        withLibrary({
            if (++attempts == 1) first
            else MockResponse().setBody("""{"id":"prompt-new","name":"$review","body":"Review the current changes and report issues."}""")
        }) { vm, writes ->
            compose.onNodeWithText("New prompt").performClick()
            compose.onNodeWithText("Title").performTextInput(title)
            compose.onNodeWithText("Prompt").performTextInput("Review the current changes and report issues.")
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { writes.size == 1 && !vm.state.value.busy }
            if (titleOnRetry != title) compose.onNode(hasSetTextAction() and hasText(title)).performTextReplacement(titleOnRetry)
            compose.onNodeWithText("Save prompt").performClick()
            compose.waitUntil(10000) { vm.state.value.notice == "Prompt saved" }
            assertEquals(2, writes.size)
            assertEquals(review, writes.last().json().text("name"))
        }
    }

    @Test fun aRetryAfterARefusalSavesEvenWhenTheSamePromptExists() =
        savesTwice(MockResponse().setResponseCode(400).setBody("""{"error":"The desktop refused"}"""), review, review)

    @Test fun textChangedAfterALostAnswerIsSavedEvenWhenItMatchesAnExistingPrompt() =
        savesTwice(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST), "Draft", review)

    @Test fun editingAsksBeforeDiscardingAndDeletingNeedsConfirmation() {
        withLibrary({ MockResponse().setResponseCode(204) }) { vm, writes ->
            act(review, "Edit saved prompt")
            compose.onNode(hasSetTextAction() and hasText(review)).performTextInput("Changed ")
            compose.onNodeWithText("Cancel").performClick()
            compose.onNodeWithText("Discard changes?").assertExists()
            compose.onNodeWithText("Keep editing").performClick()
            compose.onNode(hasSetTextAction() and hasText("Changed", substring = true)).assertExists()
            compose.onNodeWithText("Cancel").performClick()
            compose.onNodeWithText("Discard").performClick()
            assertEquals(0, writes.size)
            act(review, "Delete prompt")
            compose.onNodeWithText("Delete prompt?").assertExists()
            assertEquals(0, writes.size)
            compose.onNodeWithText("Delete prompt").performClick()
            compose.waitUntil(10000) { !vm.state.value.busy && writes.size == 1 }
            assertEquals("/api/prompts/delete", writes.single().path)
            assertEquals(MobileWireFixtures.obj("delete_prompt_request"), writes.single().json())
        }
    }

    @Test fun anUnsentCaptureDraftIsReplacedOnlyWhenThePersonAgrees() {
        withLibrary({ MockResponse().setResponseCode(500) }) { vm, _ ->
            compose.runOnUiThread { vm.saveDraft("capture", "Half-written task") }
            act(review, "Customise in Capture")
            compose.onNodeWithText("Keep draft").performClick()
            compose.runOnIdle { assertEquals("", customised) }
            act(review, "Customise in Capture")
            compose.onNodeWithText("Replace draft").performClick()
            compose.runOnIdle { assertEquals("Review the current changes and report issues.", customised) }
        }
    }
}
