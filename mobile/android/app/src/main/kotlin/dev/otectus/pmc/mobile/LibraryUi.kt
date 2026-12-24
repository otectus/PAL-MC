package dev.otectus.pmc.mobile

import android.text.format.DateUtils
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Create
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.otectus.pmc.mobile.data.MobileState
import dev.otectus.pmc.mobile.protocol.Session

@Composable
internal fun PageTitle(text: String, modifier: Modifier = Modifier) {
    val type = MaterialTheme.typography
    Text(text, modifier.semantics { heading() }, style = if (LocalDensity.current.fontScale >= 1.6f) type.headlineSmall else type.headlineLarge)
}

@Composable
internal fun LibraryConversation(session: Session, status: String, open: () -> Unit, handoff: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    val palette = LocalPmcPalette.current
    PmcCard(
        modifier = Modifier.fillMaxWidth(),
        containerColor = palette.raised,
        borderColor = if (session.minecraft) palette.accent.copy(alpha = 0.55f) else palette.line,
        onClick = open,
        contentPadding = PALLayout.groupGap,
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                val provider = session.provider.replaceFirstChar(Char::uppercase)
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (session.minecraft) {
                        PmcBadge(stringResource(R.string.mc_badge))
                    }
                    Text(
                        session.title,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                    val project = session.folderName?.takeIf(String::isNotBlank) ?: session.project?.substringAfterLast('/')?.takeIf(String::isNotBlank)
                    Text(
                        project?.let { stringResource(R.string.library_project_provider, it, provider) } ?: provider,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (session.updated > 0) Text(
                        DateUtils.formatDateTime(
                            LocalContext.current,
                            session.updated,
                            if (DateUtils.isToday(session.updated)) DateUtils.FORMAT_SHOW_TIME
                            else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH,
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant,
                    )
                }
                val indicators = listOfNotNull(
                    stringResource(R.string.session_pinned).takeIf { session.pinned },
                    stringResource(R.string.session_unread).takeIf { session.unread },
                    status.takeIf { session.status != "idle" || status != stringResource(R.string.state_idle) },
                    if (session.pendingUpdates > 0) pluralStringResource(R.plurals.session_results_waiting, session.pendingUpdates, session.pendingUpdates) else null,
                )
                if (indicators.isNotEmpty()) Text(
                    indicators.joinToString("  ·  "),
                    style = MaterialTheme.typography.labelMedium,
                    color = if (session.status == "waiting") colors.tertiary else colors.primary,
                )
                session.model?.takeIf(String::isNotBlank)?.let {
                    Text(
                        it,
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (handoff != null) IconButton(handoff) {
                Icon(Icons.Default.Share, stringResource(R.string.hand_off_session, session.title), Modifier.size(PALLayout.iconMedium), tint = colors.onSurfaceVariant)
            }
        }
    }
}

internal enum class SettingsGroup(val title: Int, val hint: Int?, val icon: ImageVector) {
    Connection(R.string.connection_settings, null, Icons.Default.Refresh),
    Themes(R.string.themes_title, R.string.themes_subtitle, Icons.Default.Create),
    Phone(R.string.appearance_alerts, R.string.appearance_hint, Icons.Default.Notifications),
    Assistant(R.string.assistant_memory, R.string.assistant_hint, Icons.Default.Star),
    Access(R.string.desktop_access, R.string.access_hint, Icons.Default.Lock),
    Owner(R.string.owner_settings, R.string.owner_hint, Icons.Default.Home),
    Pairing(R.string.pairing_maintenance, R.string.maintenance_hint, Icons.Default.Settings),
}

@Composable
internal fun SettingsIndex(state: MobileState, select: (SettingsGroup) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val palette = LocalPmcPalette.current
    val appearance = LocalPmcAppearance.current
    val groups = SettingsGroup.entries.filter { group ->
        group != SettingsGroup.Assistant || listOf("settings.get", "memory.list", "memory.retrieve").any(state::supports)
    }
    LazyColumn(contentPadding = PaddingValues(PALLayout.gutter)) {
        item { PageTitle(stringResource(R.string.nav_settings), Modifier.padding(bottom = PALLayout.gutter)) }
        items(groups.size, key = { groups[it].name }) { index ->
            val group = groups[index]
            val connection = group == SettingsGroup.Connection
            Surface(
                onClick = { select(group) },
                shape = if (connection) MaterialTheme.shapes.medium else RectangleShape,
                color = if (connection) palette.raised else colors.background,
                border = if (connection) BorderStroke(PALLayout.hairline, palette.accent.copy(alpha = 0.55f)) else null,
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = PALLayout.groupGap, vertical = PALLayout.gutter),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.gutter),
                ) {
                    if (connection) Icon(painterResource(R.drawable.ic_desktop), null, tint = palette.accentText)
                    else Icon(group.icon, null, tint = if (group == SettingsGroup.Themes) palette.accentText else colors.onSurfaceVariant)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                        Text(stringResource(group.title), style = MaterialTheme.typography.titleMedium)
                        val subtitle = when (group) {
                            SettingsGroup.Connection -> listOfNotNull(connectionTitle(state), state.desktop?.desktopName).joinToString(" · ")
                            SettingsGroup.Themes -> "${appearance.preset.label} · ${appearance.accent.label} · ${appearance.effectiveTypography.label}"
                            else -> group.hint?.let { stringResource(it) }.orEmpty()
                        }
                        Text(
                            subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.onSurfaceVariant,
                        )
                    }
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(PALLayout.iconMedium))
                }
            }
            if (!connection && index < groups.lastIndex) HorizontalDivider(Modifier.padding(start = PALLayout.headerHeight), color = sectionDivider)
        }
    }
}
