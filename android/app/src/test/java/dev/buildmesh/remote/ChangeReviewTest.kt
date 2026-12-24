package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import okhttp3.Headers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChangeReviewTest {
    @Test fun decodesGroupsReasonsAndReviewSizeHeaders() {
        val body = Json.parseToJsonElement(
            """[
                {"path":"src/app.ts","status":"modified","additions":7,"deletions":2,"review_group":"source","review_reason":"hand-written source or configuration"},
                {"path":"src/app.test.ts","status":"added","additions":10,"deletions":0,"review_group":"tests","review_reason":"test file"},
                {"path":"package-lock.json","status":"modified","additions":90,"deletions":1,"review_group":"lockfile","review_reason":"dependency lockfile"}
            ]"""
        )
        val headers = Headers.Builder()
            .add("X-Buildmesh-Changed-Files-Total", "5")
            .add("X-Buildmesh-Review-Reading-Files", "2")
            .add("X-Buildmesh-Review-Reading-Additions", "17")
            .add("X-Buildmesh-Review-Reading-Deletions", "2")
            .add("X-Buildmesh-Review-Mechanical-Files", "1")
            .add("X-Buildmesh-Review-Mechanical-Additions", "90")
            .add("X-Buildmesh-Review-Mechanical-Deletions", "1")
            .add("X-Buildmesh-Review-Suggest-Split", "true")
            .add("X-Buildmesh-Review-Split-Prompt", "Please split this change set.")
            .build()

        val window = parseChangesWindow(body, headers)

        assertEquals(3, window.files.size)
        assertEquals(5, window.total)
        assertTrue(window.truncated)
        assertEquals("source", window.files[0].reviewGroup)
        assertEquals("test file", window.files[1].reviewReason)
        val review = window.review!!
        assertEquals(2, review.readingFiles)
        assertEquals(17, review.readingAdditions)
        assertEquals(2, review.readingDeletions)
        assertEquals(1, review.mechanicalFiles)
        assertTrue(review.suggestSplit)
        assertEquals("Please split this change set.", review.splitPrompt)
    }

    @Test fun olderDesktopWithoutReviewHeadersStillRendersTheList() {
        val body = Json.parseToJsonElement(
            """[{"path":"src/app.ts","status":"modified","additions":1,"deletions":0}]"""
        )
        val window = parseChangesWindow(body, Headers.Builder().build())

        assertNull(window.review)
        assertFalse(window.truncated)
        assertEquals("source", window.files.single().reviewGroup)
        assertEquals(1, deriveReview(window.files).readingFiles)
    }

    @Test fun namesBinaryFilesAndSymlinksInPlaceOfTheCounts() {
        val body = Json.parseToJsonElement(
            """[
                {"path":"loose.md","status":"untracked","additions":3,"deletions":0},
                {"path":"logo.png","status":"deleted","additions":0,"deletions":0,"binary":true},
                {"path":"latest","status":"added","additions":1,"deletions":0,"symlink":true}
            ]"""
        )

        val rows = parseChangesWindow(body, Headers.Builder().build()).files.map(::changeDetail)

        assertEquals(listOf("untracked · +3 −0", "deleted · binary", "added · symlink"), rows)
    }

    @Test fun onlyTheDeletedRowOfAPathHasAKeyOfItsOwn() {
        val row = ReviewFile("latest", "deleted", 0, 1, "source", "hand-written source or configuration")

        val keys = listOf("deleted", "untracked", "added").map { changedFileKey(row.copy(status = it)) }

        assertEquals(listOf("deleted:latest", "latest", "latest"), keys)
    }

    @Test fun diffNamesTheKindOfTheFileThatIsThereNow() {
        fun word(vararg files: String) =
            parseDiffView(Json.parseToJsonElement("""{"files":[${files.joinToString(",")}]}""")).word

        assertNull(word())
        assertNull(word("""{"status":"modified","binary":false,"hunks":[]}"""))
        assertEquals("binary", word("""{"status":"deleted","binary":true,"hunks":[]}"""))
        assertEquals(
            "symlink",
            word("""{"status":"deleted","binary":true,"hunks":[]}""", """{"status":"added","binary":false,"symlink":true,"hunks":[]}"""),
        )
    }

    @Test fun diffKeepsEveryHunkWithItsLines() {
        val body = Json.parseToJsonElement(
            """{"files":[{"hunks":[{"old_start":0,"new_start":1,"lines":[{"line_type":"add","content":"releases/v2"}]}]}]}"""
        )

        val (hunk, lines) = parseDiffView(body).hunks.single()

        assertEquals(1L, hunk.number("new_start"))
        assertEquals("releases/v2", lines.single().text("content"))
    }

    @Test fun groupsOrderSourceTestsBeforeCollapsedMechanicalGroups() {
        val files = listOf(
            ReviewFile("package-lock.json", "modified", 90, 1, "lockfile", "dependency lockfile"),
            ReviewFile("tests/app.test.ts", "added", 10, 0, "tests", "test file"),
            ReviewFile("src/generated/api.ts", "modified", 5, 0, "generated", "generated or build output"),
            ReviewFile("src/app.ts", "modified", 7, 2, "source", "hand-written source or configuration"),
        )

        val sections = groupReviewFiles(files)

        assertEquals(listOf("source", "tests", "generated", "lockfile"), sections.map { it.group })
        assertFalse(sections[0].mechanical)
        assertFalse(sections[1].mechanical)
        assertTrue(sections[2].mechanical)
        assertTrue(sections[3].mechanical)
        assertEquals("dependency lockfile", sections[3].reason)
        assertEquals("src/app.ts", sections[0].files.single().path)
    }
}
