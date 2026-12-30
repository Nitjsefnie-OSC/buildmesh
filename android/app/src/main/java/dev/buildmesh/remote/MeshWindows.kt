package dev.buildmesh.remote

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetDefaults
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.window.DialogProperties

@Composable
private fun inAppTextSize(content: @Composable () -> Unit): @Composable () -> Unit {
    val density = LocalDensity.current
    return { CompositionLocalProvider(LocalDensity provides density, content = content) }
}

@Composable
private fun inAppTextSizeColumn(content: @Composable ColumnScope.() -> Unit): @Composable ColumnScope.() -> Unit {
    val density = LocalDensity.current
    return { CompositionLocalProvider(LocalDensity provides density) { content() } }
}

@Composable
fun MeshAlertDialog(
    onDismissRequest: () -> Unit,
    title: @Composable () -> Unit,
    text: @Composable () -> Unit,
    confirmButton: @Composable () -> Unit,
    dismissButton: (@Composable () -> Unit)? = null,
    properties: DialogProperties = DialogProperties(),
) = AlertDialog(
    onDismissRequest = onDismissRequest,
    title = inAppTextSize(title),
    text = inAppTextSize { Box(Modifier.verticalScroll(rememberScrollState())) { text() } },
    confirmButton = inAppTextSize(confirmButton),
    dismissButton = dismissButton?.let { inAppTextSize(it) },
    properties = properties,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MeshBottomSheet(
    onDismissRequest: () -> Unit,
    sheetState: SheetState = rememberModalBottomSheetState(),
    containerColor: Color = BottomSheetDefaults.ContainerColor,
    properties: ModalBottomSheetProperties = ModalBottomSheetDefaults.properties,
    content: @Composable ColumnScope.() -> Unit,
) = ModalBottomSheet(
    onDismissRequest = onDismissRequest,
    sheetState = sheetState,
    containerColor = containerColor,
    properties = properties,
    content = inAppTextSizeColumn(content),
)

@Composable
fun MeshDropdownMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    containerColor: Color = MenuDefaults.containerColor,
    content: @Composable ColumnScope.() -> Unit,
) = DropdownMenu(
    expanded = expanded,
    onDismissRequest = onDismissRequest,
    containerColor = containerColor,
    content = inAppTextSizeColumn(content),
)
