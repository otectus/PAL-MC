package dev.otectus.pmc.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.otectus.pmc.mobile.data.ConnectionState

internal enum class Destination(val label: Int) {
    Sessions(R.string.nav_chats),
    Inbox(R.string.nav_inbox),
    Minecraft(R.string.nav_minecraft),
    Work(R.string.nav_work),
    Settings(R.string.nav_settings),
}

@Composable
private fun needsLargeTypePhoneLayout(): Boolean = with(LocalDensity.current) {
    fontScale >= 1.6f && LocalWindowInfo.current.containerSize.width < PALLayout.largeTextPhoneWidth.roundToPx()
}

@Composable
private fun DestinationIcon(item: Destination, count: Int, description: String?) {
    when (item) {
        Destination.Sessions -> Icon(painterResource(R.drawable.ic_chat), description)
        Destination.Minecraft -> Icon(painterResource(R.drawable.ic_minecraft), description)
        Destination.Work -> Icon(Icons.Default.Build, description)
        Destination.Settings -> Icon(Icons.Default.Settings, description)
        Destination.Inbox -> BadgedBox(badge = {
            if (count > 0) Badge(
                containerColor = MaterialTheme.colorScheme.tertiaryContainer,
                contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
            ) {
                Text(
                    if (count > 99) stringResource(R.string.nav_99) else count.toString(),
                    Modifier.clearAndSetSemantics {},
                )
            }
        }) { Icon(Icons.Default.Notifications, description) }
    }
}

@Composable
internal fun PALNavigation(
    destination: Destination,
    count: Int,
    rail: Boolean,
    select: (Destination) -> Unit,
    compactRail: Boolean = false,
) {
    val palette = LocalPmcPalette.current
    val inboxStatus = if (count > 0) pluralStringResource(R.plurals.waiting_requests, count, count) else ""
    if (!rail && needsLargeTypePhoneLayout()) {
        var expanded by remember { mutableStateOf(false) }
        val switchLabel = stringResource(R.string.switch_section)
        Box(Modifier.fillMaxWidth()) {
            Surface(
                onClick = { expanded = true },
                color = palette.sidebar,
                modifier = Modifier.fillMaxWidth().semantics { onClick(switchLabel, action = null) },
            ) {
                Row(
                    Modifier.heightIn(min = PALLayout.primaryHeight).padding(horizontal = PALLayout.gutter),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.groupGap),
                ) {
                    DestinationIcon(destination, count, null)
                    Text(stringResource(destination.label), Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
                    Icon(Icons.Default.ArrowDropDown, null)
                }
            }
            DropdownMenu(expanded, { expanded = false }) {
                Destination.entries.forEach { item ->
                    DropdownMenuItem(
                        text = { Text(stringResource(item.label)) },
                        onClick = { expanded = false; select(item) },
                        leadingIcon = { DestinationIcon(item, count, null) },
                        trailingIcon = if (destination == item) { { Icon(Icons.Default.Check, null) } } else null,
                        modifier = Modifier.semantics {
                            selected = destination == item
                            if (item == Destination.Inbox && count > 0) stateDescription = inboxStatus
                        },
                    )
                }
            }
        }
        return
    }
    val showLabels = !rail || !compactRail
    if (rail) {
        val railColors = NavigationRailItemDefaults.colors(
            selectedIconColor = if (palette.isOriginal) palette.brightInk else palette.accentText,
            selectedTextColor = palette.accentText,
            indicatorColor = if (palette.isOriginal) palette.accent else palette.selected,
            unselectedIconColor = palette.muted,
            unselectedTextColor = palette.muted,
        )
        NavigationRail(windowInsets = WindowInsets(0), containerColor = palette.sidebar) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Destination.entries.forEach { item ->
                    val name = stringResource(item.label)
                    val modifier = if (item == Destination.Inbox && count > 0) {
                        Modifier.semantics { stateDescription = inboxStatus; liveRegion = LiveRegionMode.Polite }
                    } else Modifier
                    NavigationRailItem(
                        selected = destination == item,
                        onClick = { select(item) },
                        modifier = modifier,
                        colors = railColors,
                        icon = { DestinationIcon(item, count, name.takeUnless { showLabels }) },
                        label = if (showLabels) { { Text(name, maxLines = 1, overflow = TextOverflow.Ellipsis) } } else null,
                    )
                }
            }
        }
    } else {
        val barColors = NavigationBarItemDefaults.colors(
            selectedIconColor = if (palette.isOriginal) palette.brightInk else palette.accentText,
            selectedTextColor = palette.accentText,
            indicatorColor = if (palette.isOriginal) palette.accent else palette.selected,
            unselectedIconColor = palette.muted,
            unselectedTextColor = palette.muted,
        )
        Surface(color = palette.sidebar) {
            Row(
                Modifier.fillMaxWidth().padding(vertical = PALLayout.tight),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Destination.entries.forEach { item ->
                    val name = stringResource(item.label)
                    NavigationBarItem(
                        selected = destination == item,
                        onClick = { select(item) },
                        colors = barColors,
                        icon = { DestinationIcon(item, count, name.takeUnless { showLabels }) },
                        label = if (showLabels) { { Text(name, maxLines = 1, overflow = TextOverflow.Ellipsis) } } else null,
                        modifier = if (item == Destination.Inbox && count > 0) {
                            Modifier.semantics { stateDescription = inboxStatus; liveRegion = LiveRegionMode.Polite }
                        } else Modifier,
                    )
                }
            }
        }
    }
}

@Composable
private fun installedMobileVersion(): String {
    val context = LocalContext.current
    return remember(context.packageName) { installedAppIdentity(context).versionName }
}

@Composable
internal fun CompanionHeader(
    connection: ConnectionState,
    connectionText: String,
    onConnection: () -> Unit,
    onRetry: () -> Unit,
) {
    val palette = LocalPmcPalette.current
    val online = connection is ConnectionState.Online
    val retry = connectionPresentation(connection, previouslySynced = false).retry
    val statusColor by androidx.compose.animation.animateColorAsState(
        targetValue = when {
            palette.isOriginal && online -> palette.raised
            palette.isOriginal -> palette.approvalSurface
            online -> palette.raised
            else -> palette.approvalSurface
        },
        animationSpec = PALMotion.feedback,
        label = "connection",
    )
    val statusContentColor = when {
        online -> palette.text
        else -> if (palette.isOriginal || palette.isLight) palette.amber else palette.amber
    }
    val statusBorderColor = if (online) palette.line else palette.approvalBorder
    val label = stringResource(if (retry) R.string.retry_connection else R.string.connection_details)
    val version = installedMobileVersion()

    if (needsLargeTypePhoneLayout()) {
        Surface(
            onClick = if (retry) onRetry else onConnection,
            color = palette.sidebar,
            modifier = Modifier.fillMaxWidth().semantics { onClick(label, action = null) },
        ) {
            Column(
                Modifier.padding(horizontal = PALLayout.gutter, vertical = PALLayout.small),
                verticalArrangement = Arrangement.spacedBy(PALLayout.tight),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.groupGap),
                ) {
                    Image(painterResource(R.drawable.pmc_robot_icon), null, Modifier.size(PALLayout.portrait))
                    Column(Modifier.weight(1f)) {
                        Text(stringResource(R.string.pal_name), style = MaterialTheme.typography.titleMedium)
                        Text(version, style = MaterialTheme.typography.labelMedium, color = palette.muted)
                    }
                    Icon(if (retry) Icons.Default.Refresh else Icons.Default.Info, null)
                }
                Text(
                    connectionText,
                    Modifier.padding(start = PALLayout.primaryHeight).semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.labelMedium,
                    color = palette.muted,
                )
            }
        }
        return
    }

    Box(Modifier.fillMaxWidth().background(if (palette.isOriginal) PALBrand.surface else palette.sidebar)) {
        if (palette.isOriginal) {
            Image(
                painter = painterResource(R.drawable.pmc_overworld_dusk),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.matchParentSize(),
                alpha = 0.72f,
            )
            Box(Modifier.matchParentSize().background(Color(0x66090B16)))
        }
        val titleColor = if (palette.isOriginal) palette.onDark else palette.text
        val versionColor = if (palette.isOriginal) palette.onDark.copy(alpha = 0.80f) else palette.muted
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = PALLayout.headerHeight)
                .padding(start = PALLayout.gutter, end = PALLayout.groupGap),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
        ) {
            Image(painterResource(R.drawable.pmc_robot_icon), null, Modifier.size(PALLayout.portrait))
            Column(Modifier.weight(1f).padding(vertical = PALLayout.tight)) {
                Text(
                    text = stringResource(R.string.pal_name),
                    style = MaterialTheme.typography.titleLarge,
                    color = titleColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = version,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.labelMedium,
                    color = versionColor,
                )
            }
            Surface(
                onClick = if (retry) onRetry else onConnection,
                shape = MaterialTheme.shapes.small,
                color = statusColor,
                contentColor = statusContentColor,
                border = BorderStroke(if (palette.isOriginal) 2.dp else 1.dp, if (palette.isOriginal) palette.borderStrong else statusBorderColor),
                modifier = Modifier
                    .widthIn(max = PALLayout.statusWidth)
                    .heightIn(min = PALLayout.target)
                    .semantics { liveRegion = LiveRegionMode.Polite; onClick(label, action = null) },
            ) {
                Row(
                    Modifier.padding(horizontal = PALLayout.groupGap, vertical = PALLayout.tight),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.tight),
                ) {
                    if (connection == ConnectionState.Connecting || connection == ConnectionState.Authenticating) {
                        CircularProgressIndicator(Modifier.size(PALLayout.iconSmall), strokeWidth = PALLayout.focusStroke)
                    } else {
                        Icon(
                            if (online) Icons.Default.Check else Icons.Default.Refresh,
                            null,
                            Modifier.size(PALLayout.iconSmall),
                            tint = if (online) palette.success else statusContentColor,
                        )
                    }
                    Text(
                        connectionText,
                        style = MaterialTheme.typography.labelMedium,
                        color = statusContentColor,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        if (palette.isOriginal) {
            Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(2.dp).background(palette.borderStrong))
        }
    }
}
