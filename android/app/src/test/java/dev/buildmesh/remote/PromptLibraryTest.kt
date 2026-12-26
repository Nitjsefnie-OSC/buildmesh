package dev.buildmesh.remote

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PromptLibraryTest {
    private fun withApi(vararg responses: MockResponse, body: suspend (BuildmeshApi, MockWebServer) -> Unit) = runBlocking {
        MockWebServer().use { server ->
            responses.forEach(server::enqueue)
            val api = BuildmeshApi(server.url("/").toString(), initialCookie = "bm_session=test; Path=/")
            try { body(api, server) } finally { api.close() }
        }
    }

    private suspend fun failure(block: suspend () -> Unit): String = try {
        block()
        throw AssertionError("The request must not look successful")
    } catch (e: IllegalStateException) { e.message.orEmpty() }

    @Test fun savedPromptsReadTheDesktopListAndRejectAnOlderDesktop() = withApi(
        MockResponse().setBody(MobileWireFixtures.raw("saved_prompts")),
        MockResponse().setBody("{\"error\":\"not found\"}"),
    ) { api, server ->
        val prompts = loadSavedPrompts(api)
        assertEquals(2, prompts.size)
        assertEquals(SavedPrompt("prompt-review", "Review changes", "Review the current changes and report issues."), prompts[0])
        assertEquals("/api/prompts", server.takeRequest().path)
        assertTrue(failure { loadSavedPrompts(api) }.contains("updated desktop"))
    }

    @Test fun savingAndDeletingSendTheDesktopsOwnRequestShapes() {
        val saved = MobileWireFixtures.array("saved_prompts").first().toString()
        withApi(MockResponse().setBody(saved), MockResponse().setBody(saved), MockResponse().setResponseCode(204)) { api, server ->
            val prompt = savePrompt(api, "prompt-review", " Review changes ", "Review the current changes and report issues.\n")
            assertEquals("prompt-review", prompt.id)
            savePrompt(api, null, "New", "Text")
            deletePrompt(api, "prompt-review")
            val edit = server.takeRequest()
            assertEquals("/api/prompts/save", edit.path)
            assertEquals(MobileWireFixtures.obj("save_prompt_request"), Json.parseToJsonElement(edit.body.readUtf8()))
            assertFalse("A new prompt names no id", Json.parseToJsonElement(server.takeRequest().body.readUtf8()).obj().containsKey("id"))
            val delete = server.takeRequest()
            assertEquals("/api/prompts/delete", delete.path)
            assertEquals(MobileWireFixtures.obj("delete_prompt_request"), Json.parseToJsonElement(delete.body.readUtf8()))
        }
    }

    @Test fun anOlderDesktopsWebPageIsNotAnAcknowledgedWrite() {
        val page = { MockResponse().setBody("<!doctype html><html><body></body></html>") }
        withApi(page(), page()) { api, _ ->
            assertTrue(failure { savePrompt(api, null, "Name", "Text") }.contains("updated desktop"))
            assertTrue(failure { deletePrompt(api, "prompt-review") }.contains("updated desktop"))
        }
    }

    @Test fun limitsMatchTheDesktops() {
        assertNull(promptProblem("n".repeat(120), "b".repeat(64 * 1024)))
        assertNull("Characters are counted, not UTF-16 units", promptProblem("🚀".repeat(120), "b"))
        assertNotNull(promptProblem("n".repeat(121), "b"))
        assertNotNull(promptProblem("n", "é".repeat(32 * 1024 + 1)))
        assertTrue(fitsLaunch("b".repeat(16_000)))
        assertFalse(fitsLaunch("b".repeat(16_001)))
    }

    @Test fun duplicatingNamesACopyThatStillFitsAndCreatesANewPrompt() {
        val copy = PromptEdit.duplicate(SavedPrompt("id", "n".repeat(120), "Body"))
        assertNull(copy.id)
        assertEquals("n".repeat(113) + " (copy)", copy.name)
        assertNull(promptProblem(copy.name, copy.body))
        assertEquals("🚀".repeat(113) + " (copy)", PromptEdit.duplicate(SavedPrompt("id", "🚀".repeat(120), "Body")).name)
        assertEquals("🚀".repeat(110) + " (copy)", PromptEdit.duplicate(SavedPrompt("id", "🚀".repeat(110), "Body")).name)
    }

    @Test fun searchNeedsEveryWordInTheTitleOrText() {
        val prompts = listOf(SavedPrompt("a", "Review changes", "Report issues"), SavedPrompt("b", "Add tests", "Cover the change"))
        assertEquals(prompts, searchPrompts(prompts, " "))
        assertEquals(listOf("a"), searchPrompts(prompts, "ISSUES  review").map { it.id })
        assertEquals(emptyList<SavedPrompt>(), searchPrompts(prompts, "review tests"))
    }
}
