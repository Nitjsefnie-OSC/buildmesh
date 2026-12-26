package dev.buildmesh.remote

import androidx.compose.runtime.saveable.listSaver
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.*

const val PROMPT_NAME_MAX_CHARS = 120
const val PROMPT_BODY_MAX_BYTES = 64 * 1024

const val LAUNCH_PROMPT_MAX_BYTES = 16_000

data class SavedPrompt(val id: String, val name: String, val body: String)

data class PromptSaveResult(val token: String, val saved: SavedPrompt? = null, val error: String = "", val refused: Boolean = false)

data class PromptEdit(val title: String, val id: String?, val name: String, val body: String, val token: String = newOperationKey()) {
    companion object {
        fun new(body: String = "") = PromptEdit("New prompt", null, "", body)
        fun edit(prompt: SavedPrompt) = PromptEdit("Edit saved prompt", prompt.id, prompt.name, prompt.body)
        fun duplicate(prompt: SavedPrompt) =
            PromptEdit("Duplicate prompt", null, "${takeCharacters(prompt.name, PROMPT_NAME_MAX_CHARS - 7)} (copy)", prompt.body)

        val Saver = listSaver<PromptEdit?, String?>(
            save = { edit -> edit?.let { listOf(it.title, it.id, it.name, it.body, it.token) }.orEmpty() },
            restore = { (title, id, name, body, token) -> PromptEdit(title!!, id, name!!, body!!, token!!) },
        )
    }
}

fun readSavedPrompt(row: JsonObject): SavedPrompt {
    val prompt = SavedPrompt(row.text("id"), row.text("name"), row.text("body"))
    return prompt.takeIf { it.id.isNotEmpty() } ?: unexpectedResponse("prompt")
}

fun readSavedPrompts(body: JsonElement): List<SavedPrompt> {
    if (body is JsonArray) return body.objects().map(::readSavedPrompt)
    if (body is JsonObject && body.text("error") == "not found") {
        error("Saved prompts require an updated desktop app.")
    }
    error("The desktop sent an unexpected prompts response. Update Buildmesh and refresh.")
}

suspend fun loadSavedPrompts(api: BuildmeshApi): List<SavedPrompt> = readSavedPrompts(api.get("/api/prompts"))

suspend fun savePrompt(api: BuildmeshApi, id: String?, name: String, body: String): SavedPrompt = promptWrite {
    readSavedPrompt(api.post("/api/prompts/save", savePromptBody(id, name, body)).obj())
}

suspend fun deletePrompt(api: BuildmeshApi, id: String) {
    promptWrite { api.post("/api/prompts/delete", buildJsonObject { put("id", id) }) }
}

private suspend fun <T> promptWrite(write: suspend () -> T): T = try {
    write()
} catch (e: SerializationException) {
    throw IllegalStateException("Changing prompts from this phone requires an updated desktop app.", e)
}

fun savePromptBody(id: String?, name: String, body: String): JsonObject = buildJsonObject {
    id?.let { put("id", it) }
    put("name", name.trim())
    put("body", body.trim())
}

private fun takeCharacters(text: String, count: Int): String =
    if (text.codePointCount(0, text.length) <= count) text else text.substring(0, text.offsetByCodePoints(0, count))

fun promptProblem(name: String, body: String): String? = when {
    name.trim().let { it.codePointCount(0, it.length) } > PROMPT_NAME_MAX_CHARS ->
        "Use a title of at most $PROMPT_NAME_MAX_CHARS characters."
    body.trim().toByteArray(Charsets.UTF_8).size > PROMPT_BODY_MAX_BYTES -> "Use at most 64 KiB of prompt text."
    else -> null
}

fun fitsLaunch(prompt: String): Boolean = prompt.toByteArray(Charsets.UTF_8).size <= LAUNCH_PROMPT_MAX_BYTES

fun searchPrompts(prompts: List<SavedPrompt>, query: String): List<SavedPrompt> {
    val words = query.trim().split(Regex("\\s+"))
    return prompts.filter { prompt -> words.all { "${prompt.name}\n${prompt.body}".contains(it, ignoreCase = true) } }
}
