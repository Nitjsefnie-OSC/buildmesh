package dev.buildmesh.remote

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.core.app.ApplicationProvider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class WindowTextSizeTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val store = DisplayPreferencesStore(ApplicationProvider.getApplicationContext<Application>())
    private val mesh = Json.parseToJsonElement("""{"id":1,"name":"Buildmesh"}""").jsonObject
    private var apply: (DisplaySettings) -> Unit = {}

    @After fun resetSettings() = store.write(DisplaySettings(ThemeChoice.Dark, 100, false))

    private fun show(content: @Composable () -> Unit) {
        store.write(DisplaySettings(ThemeChoice.Dark, 100, false))
        compose.setContent {
            BuildmeshTheme {
                apply = LocalDisplaySettingsController.current
                content()
            }
        }
    }

    private fun setTextSize(percent: Int) {
        compose.runOnIdle { apply(DisplaySettings(ThemeChoice.Dark, percent, false)) }
        compose.waitForIdle()
    }

    private fun SemanticsNodeInteraction.layout(): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        fetchSemanticsNode().config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(results)
        return results.single()
    }

    private fun layoutOf(text: String) = compose.onNodeWithText(text, useUnmergedTree = true).layout()

    private fun fontScale(text: String) = layoutOf(text).layoutInput.density.fontScale

    private fun growsWithTheSetting(vararg texts: String) {
        val before = texts.map { fontScale(it) }
        setTextSize(150)
        texts.forEachIndexed { index, text ->
            assertEquals(text, 1.5f, fontScale(text) / before[index], 0.01f)
            val layout = layoutOf(text)
            assertEquals(text, text.length, layout.getLineEnd(layout.lineCount - 1, visibleEnd = true))
            val widest = (0 until layout.lineCount).maxOf { layout.getLineRight(it) - layout.getLineLeft(it) }
            val height = layout.getLineBottom(layout.lineCount - 1)
            assertTrue("$text needs $widest x $height, has ${layout.size}", widest <= layout.size.width + 1f && height <= layout.size.height + 1f)
        }
    }

    @Test fun sheetTextFollowsTheSetting() {
        show { MeshActionsSheet(mesh, {}, onNewBlankNode = {}, onOpenPrompts = {}, onOpenChannel = {}, onOpenPulls = {}, onOpenIssues = {}, onOpenArchive = {}) }
        growsWithTheSetting("Buildmesh", "New blank node", "Start an agent from a saved or built-in prompt", "Pull requests")
        compose.onNodeWithText("Resume an existing CLI session").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Spawn an agent prefilled with an issue").performScrollTo().assertIsDisplayed()
    }

    @OptIn(ExperimentalMaterial3Api::class)
    @Test fun theTeamSheetShowsTheWholeNameAndLine() {
        show {
            MeshBottomSheet({}) {
                RosterRow(selected = false, glyph = {}, name = "Fix the settings dialog", line = "Waiting for your answer on the tests", waiting = true, age = "12m", onClick = {}, onOpen = {})
            }
        }
        growsWithTheSetting("Fix the settings dialog", "Waiting for your answer on the tests", "Terminal")
    }

    @Test fun dialogTextFollowsTheSettingAndScrolls() {
        show {
            MeshAlertDialog(
                onDismissRequest = {},
                title = { Text("Close the agent?") },
                text = { Column { repeat(40) { Text("Line $it") } } },
                confirmButton = { MeshTextButton(onClick = {}) { Text("Close agent") } },
                dismissButton = { MeshTextButton(quiet = true, onClick = {}) { Text("Cancel") } },
            )
        }
        growsWithTheSetting("Close the agent?", "Line 0", "Close agent", "Cancel")
        compose.onNodeWithText("Line 39").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Close agent").assertIsDisplayed()
        compose.onNodeWithText("Cancel").assertIsDisplayed()
    }

    @Test fun menuTextFollowsTheSetting() {
        show { Box { MeshDropdownMenu(true, {}) { DropdownMenuItem(text = { Text("Edit saved prompt") }, onClick = {}) } } }
        growsWithTheSetting("Edit saved prompt")
    }
}
