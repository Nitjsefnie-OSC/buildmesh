package dev.buildmesh.remote

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject

@Composable
fun NoProcessNotice(node: JsonObject, state: RemoteState, error: String = "", onStart: () -> Unit) {
    val control = when {
        canResumeNode(node, state.providers) -> "Resume agent"
        canRestartNode(node, state.providers) -> "Restart agent"
        else -> null
    }
    val starting = isStarting(node)
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().background(if (starting) MeshColors.surface else MeshColors.amber.copy(alpha = 0.15f)).padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(noProcessText(node, state.providers, state.loaded), style = MaterialTheme.typography.bodySmall,
                color = if (starting) MeshColors.secondary else MeshColors.text, modifier = Modifier.weight(1f))
            if (control != null) {
                OutlinedButton(colors = buildmeshSecondaryButtonColors(), shape = MaterialTheme.shapes.small,
                    enabled = !state.busy, onClick = onStart) { Text(control) }
            }
        }
        HorizontalDivider(color = if (starting) MeshColors.borderDefault else MeshColors.amber.copy(alpha = 0.35f), thickness = 1.dp)
        if (error.isNotEmpty()) Text(error, style = MaterialTheme.typography.bodySmall, color = MeshColors.redStrong,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
    }
}
