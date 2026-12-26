package dev.buildmesh.remote

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

private data class IconCircle(val x: Float, val y: Float, val radius: Float, val filled: Boolean = false)

private data class IconDrawing(val path: String, val circles: List<IconCircle> = emptyList())

private val DRAWINGS = mapOf(
    RelayIconKind.Waiting to IconDrawing("", listOf(IconCircle(12f, 12f, 3.9f), IconCircle(12f, 12f, 1.8f, filled = true))),
    RelayIconKind.Failed to IconDrawing("M9.2 9.2L14.8 14.8M14.8 9.2L9.2 14.8"),
    RelayIconKind.Asked to IconDrawing("M7 12.5l3.5 3.5L17 8.5"),
    RelayIconKind.Merged to IconDrawing(
        "M8 8.5v7M8 8.5c0 3 2.5 4.5 6.5 4.5",
        listOf(IconCircle(8f, 6.5f, 2f), IconCircle(8f, 17.5f, 2f), IconCircle(16.5f, 13f, 2f)),
    ),
    RelayIconKind.PrOpened to IconDrawing(
        "M7.5 8.5v7M16.5 15.5V9a2.5 2.5 0 0 0-2.5-2.5h-2M13.5 4.5l-2 2 2 2",
        listOf(IconCircle(7.5f, 6.5f, 2f), IconCircle(7.5f, 17.5f, 2f), IconCircle(16.5f, 17.5f, 2f)),
    ),
    RelayIconKind.PrClosed to IconDrawing(
        "M7.5 8.5v7M16.5 15.5V12M14.5 5l4 4M18.5 5l-4 4",
        listOf(IconCircle(7.5f, 6.5f, 2f), IconCircle(7.5f, 17.5f, 2f), IconCircle(16.5f, 17.5f, 2f)),
    ),
    RelayIconKind.IssueOpened to IconDrawing("M12 9v6M9 12h6", listOf(IconCircle(12f, 12f, 6f))),
    RelayIconKind.IssueClosed to IconDrawing("M9.5 12.2l1.8 1.8 3.4-3.6", listOf(IconCircle(12f, 12f, 6f))),
    RelayIconKind.Circuit to IconDrawing("M17.5 9.5A6 6 0 0 0 7 8.5M6.5 14.5A6 6 0 0 0 17 15.5M7 5.5v3h3M17 18.5v-3h-3"),
    RelayIconKind.Update to IconDrawing("", listOf(IconCircle(12f, 12f, 2f, filled = true))),
    RelayIconKind.You to IconDrawing("M6 12h11M13 8l4 4-4 4"),
    RelayIconKind.Companion to IconDrawing("M12 5.5L13.6 10.4 18.5 12 13.6 13.6 12 18.5 10.4 13.6 5.5 12 10.4 10.4Z"),
    RelayIconKind.Quiet to IconDrawing("M12 8.8V12l2.2 1.6", listOf(IconCircle(12f, 12f, 6f))),
)

private fun iconColor(kind: RelayIconKind): Color = when (kind) {
    RelayIconKind.Waiting -> MeshColors.status("awaiting_input")
    RelayIconKind.Failed -> MeshColors.status("error")
    RelayIconKind.Merged -> MeshColors.green
    RelayIconKind.You -> MeshColors.text
    RelayIconKind.Companion -> MeshColors.violetStrong
    RelayIconKind.Asked, RelayIconKind.PrClosed, RelayIconKind.IssueClosed, RelayIconKind.Update -> MeshColors.muted
    RelayIconKind.PrOpened, RelayIconKind.IssueOpened, RelayIconKind.Circuit, RelayIconKind.Quiet -> MeshColors.secondary
}

@Composable
fun RelayIcon(kind: RelayIconKind, modifier: Modifier = Modifier) {
    val color = iconColor(kind)
    val drawing = DRAWINGS.getValue(kind)
    val path = remember(kind) { PathParser().parsePathString(drawing.path).toPath() }
    Canvas(modifier.size(20.dp).semantics { contentDescription = kind.label }) {
        scale(size.width / 24f, size.height / 24f, pivot = Offset.Zero) {
            val stroke = Stroke(1.6f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            drawing.circles.forEach { circle ->
                val center = Offset(circle.x, circle.y)
                if (circle.filled) drawCircle(color, circle.radius, center) else drawCircle(color, circle.radius, center, style = stroke)
            }
            drawPath(path, color, style = stroke)
        }
    }
}
