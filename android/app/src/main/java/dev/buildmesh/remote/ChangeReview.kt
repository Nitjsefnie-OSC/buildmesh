package dev.buildmesh.remote

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import okhttp3.Headers

internal val REVIEW_GROUP_ORDER = listOf("source", "tests", "generated", "lockfile", "snapshot")
internal val MECHANICAL_REVIEW_GROUPS = setOf("generated", "lockfile", "snapshot")
internal val REVIEW_GROUP_META = mapOf(
    "source" to ("Source" to "hand-written source or configuration"),
    "tests" to ("Tests" to "test file"),
    "generated" to ("Generated" to "generated or build output"),
    "lockfile" to ("Lockfile" to "dependency lockfile"),
    "snapshot" to ("Snapshot" to "recorded test snapshot"),
)

internal data class ReviewFile(
    val path: String,
    val status: String,
    val additions: Int,
    val deletions: Int,
    val reviewGroup: String,
    val reviewReason: String,
    val binary: Boolean = false,
    val symlink: Boolean = false,
)

internal fun fileKindWord(binary: Boolean, symlink: Boolean): String? = when {
    symlink -> "symlink"
    binary -> "binary"
    else -> null
}

internal fun changeDetail(file: ReviewFile): String =
    "${file.status} · ${fileKindWord(file.binary, file.symlink) ?: "+${file.additions} −${file.deletions}"}"

internal fun changedFileKey(file: ReviewFile): String =
    if (file.status == "deleted") "deleted:${file.path}" else file.path

internal data class DiffView(val hunks: List<Pair<JsonObject, List<JsonObject>>>, val word: String?)

internal fun parseDiffView(body: JsonElement): DiffView {
    val files = body.obj().arrayAt("files")
    return DiffView(
        hunks = files.flatMap { it.arrayAt("hunks") }.map { it to it.arrayAt("lines") },
        word = files.lastOrNull()?.let { fileKindWord(it.flag("binary"), it.flag("symlink")) },
    )
}

internal data class ChangeSetReview(
    val readingFiles: Int,
    val readingAdditions: Int,
    val readingDeletions: Int,
    val mechanicalFiles: Int,
    val mechanicalAdditions: Int,
    val mechanicalDeletions: Int,
    val suggestSplit: Boolean,
    val splitPrompt: String,
) {
    val readingLines: Int get() = readingAdditions + readingDeletions
    val mechanicalLines: Int get() = mechanicalAdditions + mechanicalDeletions
}

internal data class ChangesWindow(
    val files: List<ReviewFile>,
    val total: Int,
    val truncated: Boolean,
    val review: ChangeSetReview?,
)

internal data class ReviewSection(
    val group: String,
    val label: String,
    val reason: String,
    val mechanical: Boolean,
    val files: List<ReviewFile>,
)

private const val READING_FILES_HEADER = "X-Buildmesh-Review-Reading-Files"
private const val READING_ADDITIONS_HEADER = "X-Buildmesh-Review-Reading-Additions"
private const val READING_DELETIONS_HEADER = "X-Buildmesh-Review-Reading-Deletions"
private const val MECHANICAL_FILES_HEADER = "X-Buildmesh-Review-Mechanical-Files"
private const val MECHANICAL_ADDITIONS_HEADER = "X-Buildmesh-Review-Mechanical-Additions"
private const val MECHANICAL_DELETIONS_HEADER = "X-Buildmesh-Review-Mechanical-Deletions"
private const val SUGGEST_SPLIT_HEADER = "X-Buildmesh-Review-Suggest-Split"
private const val SPLIT_PROMPT_HEADER = "X-Buildmesh-Review-Split-Prompt"

internal fun parseChangesWindow(body: JsonElement, headers: Headers): ChangesWindow {
    val files = body.objects().map { entry ->
        val group = entry.text("review_group").takeIf { it in REVIEW_GROUP_ORDER } ?: "source"
        ReviewFile(
            path = entry.text("path"),
            status = entry.text("status"),
            additions = entry.number("additions").toInt(),
            deletions = entry.number("deletions").toInt(),
            reviewGroup = group,
            reviewReason = entry.text("review_reason").ifEmpty { REVIEW_GROUP_META.getValue(group).second },
            binary = entry.flag("binary"),
            symlink = entry.flag("symlink"),
        )
    }
    val reportedTotal = headers["X-Buildmesh-Changed-Files-Total"]?.toIntOrNull()?.takeIf { it > 0 }
    val total = reportedTotal ?: files.size
    return ChangesWindow(
        files = files,
        total = total,
        truncated = files.size < total,
        review = parseReviewHeaders(headers),
    )
}

internal fun parseReviewHeaders(headers: Headers): ChangeSetReview? {
    fun number(name: String): Int? = headers[name]?.trim()?.toIntOrNull()?.takeIf { it >= 0 }
    val readingFiles = number(READING_FILES_HEADER) ?: return null
    val readingAdditions = number(READING_ADDITIONS_HEADER) ?: return null
    val readingDeletions = number(READING_DELETIONS_HEADER) ?: return null
    val mechanicalFiles = number(MECHANICAL_FILES_HEADER) ?: return null
    val mechanicalAdditions = number(MECHANICAL_ADDITIONS_HEADER) ?: return null
    val mechanicalDeletions = number(MECHANICAL_DELETIONS_HEADER) ?: return null
    return ChangeSetReview(
        readingFiles = readingFiles,
        readingAdditions = readingAdditions,
        readingDeletions = readingDeletions,
        mechanicalFiles = mechanicalFiles,
        mechanicalAdditions = mechanicalAdditions,
        mechanicalDeletions = mechanicalDeletions,
        suggestSplit = headers[SUGGEST_SPLIT_HEADER] == "true",
        splitPrompt = headers[SPLIT_PROMPT_HEADER].orEmpty(),
    )
}

internal fun deriveReview(files: List<ReviewFile>): ChangeSetReview {
    var readingFiles = 0
    var readingAdditions = 0
    var readingDeletions = 0
    var mechanicalFiles = 0
    var mechanicalAdditions = 0
    var mechanicalDeletions = 0
    for (file in files) {
        if (file.reviewGroup in MECHANICAL_REVIEW_GROUPS) {
            mechanicalFiles += 1
            mechanicalAdditions += file.additions
            mechanicalDeletions += file.deletions
        } else {
            readingFiles += 1
            readingAdditions += file.additions
            readingDeletions += file.deletions
        }
    }
    return ChangeSetReview(
        readingFiles = readingFiles,
        readingAdditions = readingAdditions,
        readingDeletions = readingDeletions,
        mechanicalFiles = mechanicalFiles,
        mechanicalAdditions = mechanicalAdditions,
        mechanicalDeletions = mechanicalDeletions,
        suggestSplit = false,
        splitPrompt = "",
    )
}

internal fun groupReviewFiles(files: List<ReviewFile>): List<ReviewSection> =
    REVIEW_GROUP_ORDER.mapNotNull { group ->
        val groupFiles = files.filter { it.reviewGroup == group }.sortedBy { it.path }
        if (groupFiles.isEmpty()) return@mapNotNull null
        val meta = REVIEW_GROUP_META.getValue(group)
        ReviewSection(
            group = group,
            label = meta.first,
            reason = groupFiles.first().reviewReason.ifEmpty { meta.second },
            mechanical = group in MECHANICAL_REVIEW_GROUPS,
            files = groupFiles,
        )
    }
