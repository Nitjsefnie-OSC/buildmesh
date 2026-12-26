package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp

private const val PATH_SCHEME = "buildmesh-path:"

internal const val GRID_LINK = "$NODE_LINK_SCHEME://grid"

private fun isBuildmeshLink(href: String) = href == GRID_LINK || nodeIdFromLink(href) > 0L

private fun linkStyles() = TextLinkStyles(style = SpanStyle(color = MeshColors.accentStrong, textDecoration = TextDecoration.Underline))
private fun codeStyle() = SpanStyle(fontFamily = FontFamily.Monospace, background = MeshColors.cardHover, color = MeshColors.text)
private fun pathStyle() = SpanStyle(fontFamily = FontFamily.Monospace, color = MeshColors.accentStrong)

@Composable
fun ChatMessageText(
    text: String,
    basePath: String?,
    githubUrl: String?,
    onOpenPath: (String) -> Unit,
    modifier: Modifier = Modifier,
    maxBlocks: Int = Int.MAX_VALUE,
    onBuildmeshLink: ((String) -> Unit)? = null,
) {
    val blocks = remember(text, basePath) { parseChatBlocks(text, basePath) }
    val uriHandler = LocalUriHandler.current
    val listener = remember(onOpenPath, onBuildmeshLink, uriHandler) {
        object : LinkInteractionListener {
            override fun onClick(link: LinkAnnotation) {
                val url = (link as? LinkAnnotation.Url)?.url ?: return
                if (url.startsWith(PATH_SCHEME)) onOpenPath(url.removePrefix(PATH_SCHEME))
                else if (isBuildmeshLink(url)) onBuildmeshLink?.invoke(url)
                else runCatching { uriHandler.openUri(url) }
            }
        }
    }
    Column(modifier) {
        blocks.take(maxBlocks).forEach { block -> ChatBlockView(block, githubUrl, listener, onBuildmeshLink != null) }
    }
}

@Composable
private fun ChatBlockView(block: ChatBlock, githubUrl: String?, listener: LinkInteractionListener, appLinks: Boolean) {
    when (block) {
        is ChatBlock.Paragraph -> Text(inlineText(block.inlines, githubUrl, listener, appLinks), style = MaterialTheme.typography.bodyMedium, color = MeshColors.text)
        is ChatBlock.Heading -> Text(
            inlineText(block.inlines, githubUrl, listener, appLinks),
            style = when (block.level) {
                1 -> MaterialTheme.typography.titleLarge
                2 -> MaterialTheme.typography.titleMedium
                else -> MaterialTheme.typography.titleSmall
            },
            fontWeight = FontWeight.SemiBold,
            color = MeshColors.text,
        )
        is ChatBlock.BulletItem -> MarkerRow("•", block.inlines, githubUrl, listener, appLinks)
        is ChatBlock.OrderedItem -> MarkerRow("${block.number}.", block.inlines, githubUrl, listener, appLinks)
        is ChatBlock.BlockQuote -> Surface(color = MeshColors.card, shape = MaterialTheme.shapes.small, modifier = Modifier.padding(vertical = 2.dp)) {
            Column(Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
                block.blocks.forEach { inner -> ChatBlockView(inner, githubUrl, listener, appLinks) }
            }
        }
        is ChatBlock.CodeBlock -> Surface(
            color = MeshColors.input,
            shape = MaterialTheme.shapes.small,
            border = BorderStroke(1.dp, MeshColors.borderDefault),
            modifier = Modifier.padding(vertical = 2.dp),
        ) {
            Text(block.code, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MeshColors.text, modifier = Modifier.padding(8.dp))
        }
        is ChatBlock.Table -> TableView(block, githubUrl, listener, appLinks)
        ChatBlock.Rule -> HorizontalDivider(color = MeshColors.borderSubtle, modifier = Modifier.padding(vertical = 4.dp))
    }
}

@Composable
private fun TableView(table: ChatBlock.Table, githubUrl: String?, listener: LinkInteractionListener, appLinks: Boolean) {
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val body = MaterialTheme.typography.bodySmall.copy(color = MeshColors.text)
    val header = body.copy(fontWeight = FontWeight.SemiBold)
    val rows = remember(table, githubUrl, listener, appLinks, body.color) {
        table.rows.map { cells -> cells.map { inlineText(it, githubUrl, listener, appLinks) } }
    }
    fun styleOf(row: Int) = if (row == 0) header else body
    val density = LocalDensity.current
    val widths = remember(table, measurer, density, body) {
        with(density) {
            rows.first().indices.map { column ->
                rows.withIndex().maxOf { (row, cells) -> measurer.measure(cells[column], styleOf(row), softWrap = false, maxLines = 1).size.width }.toDp() + 1.dp
            }
        }
    }
    Surface(
        shape = MaterialTheme.shapes.small,
        color = MeshColors.card,
        border = BorderStroke(1.dp, MeshColors.borderDefault),
        modifier = Modifier.padding(vertical = 2.dp),
    ) {
        Column(
            Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 6.dp).width(IntrinsicSize.Max),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            rows.forEachIndexed { row, cells ->
                Row(Modifier.semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    cells.forEachIndexed { column, cell ->
                        Text(cell, Modifier.width(widths[column]), style = styleOf(row), maxLines = 1, softWrap = false)
                    }
                }
                if (row == 0) HorizontalDivider(color = MeshColors.borderSubtle)
            }
        }
    }
}

@Composable
private fun MarkerRow(marker: String, inlines: List<ChatInline>, githubUrl: String?, listener: LinkInteractionListener, appLinks: Boolean) {
    Row {
        Text(marker, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary, modifier = Modifier.padding(end = 6.dp))
        Text(inlineText(inlines, githubUrl, listener, appLinks), style = MaterialTheme.typography.bodyMedium, color = MeshColors.text)
    }
}

private fun inlineText(inlines: List<ChatInline>, githubUrl: String?, listener: LinkInteractionListener, appLinks: Boolean): AnnotatedString =
    buildAnnotatedString { inlines.forEach { appendInline(it, githubUrl, listener, appLinks) } }

private fun plainOf(inline: ChatInline): String = when (inline) {
    is ChatInline.Text -> inline.text
    is ChatInline.Code -> inline.code
    is ChatInline.Strong -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.Emphasis -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.Link -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.IssueRef -> inline.text
}

private fun AnnotatedString.Builder.appendInline(inline: ChatInline, githubUrl: String?, listener: LinkInteractionListener, appLinks: Boolean) {
    when (inline) {
        is ChatInline.Text -> append(inline.text)
        is ChatInline.Code -> {
            val path = inline.resolvedPath
            if (path == null) withStyle(codeStyle()) { append(inline.code) }
            else withLink(LinkAnnotation.Url(url = PATH_SCHEME + path, styles = linkStyles(), linkInteractionListener = listener)) {
                withStyle(pathStyle()) { append(inline.code) }
            }
        }
        is ChatInline.Strong -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
            inline.children.forEach { appendInline(it, githubUrl, listener, appLinks) }
        }
        is ChatInline.Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
            inline.children.forEach { appendInline(it, githubUrl, listener, appLinks) }
        }
        is ChatInline.Link -> {
            val path = if (inline.web) null else inline.resolvedPath
            if (path == null && !inline.web && !(appLinks && isBuildmeshLink(inline.href))) append(plainOf(inline))
            else withLink(LinkAnnotation.Url(url = if (path != null) PATH_SCHEME + path else inline.href, styles = linkStyles(), linkInteractionListener = listener)) {
                append(plainOf(inline))
            }
        }
        is ChatInline.IssueRef -> {
            if (githubUrl.isNullOrEmpty()) append(inline.text)
            else withLink(LinkAnnotation.Url(url = "$githubUrl/issues/${inline.number}", styles = linkStyles(), linkInteractionListener = listener)) {
                append(inline.text)
            }
        }
    }
}
