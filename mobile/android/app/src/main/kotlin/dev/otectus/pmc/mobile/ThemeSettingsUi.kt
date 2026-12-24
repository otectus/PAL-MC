@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package dev.otectus.pmc.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/**
 * Visual theme gallery mirroring desktop PAL for MC's `Settings → Themes` screen:
 * 10 presets (Deepslate through Minimal), 6 accents, saturation slider (0..100%), and typography modes.
 */
@Composable
internal fun ThemeSettingsSection(
    appearance: PmcAppearance,
    store: PmcThemeStore,
) {
    val palette = LocalPmcPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(PALLayout.gutter)) {
        // Live theme preview banner
        Box(
            Modifier
                .fillMaxWidth()
                .clip(MaterialTheme.shapes.medium)
                .background(if (palette.isOriginal) PALBrand.surface else palette.surface)
                .border(
                    width = if (palette.isOriginal) 2.dp else 1.dp,
                    color = if (palette.isOriginal) palette.borderStrong else palette.accent.copy(alpha = 0.55f),
                    shape = MaterialTheme.shapes.medium,
                ),
        ) {
            if (palette.isOriginal) {
                Image(
                    painter = painterResource(R.drawable.pmc_overworld_dusk),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.matchParentSize(),
                    alpha = 0.72f,
                )
            }
            Column(
                Modifier.padding(PALLayout.gutter),
                verticalArrangement = Arrangement.spacedBy(PALLayout.small),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.groupGap),
                ) {
                    Image(
                        painter = painterResource(R.drawable.pmc_robot_icon),
                        contentDescription = null,
                        modifier = Modifier.size(44.dp),
                    )
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = appearance.preset.label,
                            style = MaterialTheme.typography.titleLarge,
                            color = if (palette.isOriginal) palette.onDark else palette.text,
                        )
                        Text(
                            text = appearance.preset.tagline,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (palette.isOriginal) palette.onDark.copy(alpha = 0.85f) else palette.muted,
                        )
                    }
                    PmcBadge(
                        text = appearance.accent.label,
                        containerColor = if (palette.isOriginal) palette.raised else palette.selected,
                        contentColor = if (palette.isOriginal) palette.accent else palette.accentText,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                    PmcBadge(
                        text = "MC 1.21.1 · NeoForge",
                        containerColor = palette.approvalSurface,
                        contentColor = if (palette.isLight || palette.isOriginal) palette.amber else palette.amber,
                        borderColor = palette.approvalBorder,
                    )
                    PmcBadge(
                        text = "Parity: exact_match",
                        containerColor = palette.raised,
                        contentColor = palette.success,
                        borderColor = palette.success.copy(alpha = 0.6f),
                    )
                }
            }
        }

        if (palette.isOriginal) {
            Text(
                text = stringResource(R.string.themes_original_note),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // Active theme 2-column visual gallery
        Text(
            text = stringResource(R.string.themes_palette),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            PmcPreset.entries.chunked(2).forEach { pair ->
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
                ) {
                    pair.forEach { preset ->
                        PresetTile(
                            preset = preset,
                            selected = appearance.preset == preset,
                            accent = appearance.accent,
                            saturation = appearance.clampedSaturation,
                            onClick = { store.setPreset(preset) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (pair.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }

        // Accent chips
        Text(
            text = stringResource(R.string.themes_accent),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
            verticalArrangement = Arrangement.spacedBy(PALLayout.tight),
        ) {
            PmcAccent.entries.forEach { accent ->
                FilterChip(
                    selected = appearance.accent == accent,
                    onClick = { store.setAccent(accent) },
                    label = { Text(accent.label) },
                    leadingIcon = if (accent != PmcAccent.Automatic) {
                        {
                            Box(
                                Modifier
                                    .size(12.dp)
                                    .clip(CircleShape)
                                    .background(PmcPalette.accentSwatch(accent))
                                    .border(1.dp, MaterialTheme.colorScheme.outline, CircleShape),
                            )
                        }
                    } else null,
                )
            }
        }

        // Saturation slider
        Column(verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.themes_saturation),
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.semantics { heading() },
                )
                Text(
                    text = "${appearance.clampedSaturation}%",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.primary,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Slider(
                value = appearance.clampedSaturation.toFloat(),
                onValueChange = { store.setSaturation((it / 5f).roundToInt() * 5) },
                valueRange = 0f..100f,
                steps = 19,
            )
        }

        // Typography selector
        Text(
            text = stringResource(R.string.themes_typography),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
            verticalArrangement = Arrangement.spacedBy(PALLayout.tight),
        ) {
            PmcTypography.entries.forEach { mode ->
                FilterChip(
                    selected = appearance.effectiveTypography == mode,
                    onClick = { store.setTypography(mode) },
                    label = { Text(mode.label) },
                )
            }
        }
        Text(
            text = appearance.effectiveTypography.detail,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        // Reset theme action
        Row(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            OutlinedButton(onClick = store::reset) {
                Text(stringResource(R.string.themes_reset))
            }
        }
    }
}

@Composable
private fun PresetTile(
    preset: PmcPreset,
    selected: Boolean,
    accent: PmcAccent,
    saturation: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val preview = remember(preset, accent, saturation) {
        PmcPalette.resolve(preset, accent, saturation)
    }
    val activePalette = LocalPmcPalette.current
    val shape = MaterialTheme.shapes.medium
    Surface(
        modifier = modifier
            .clip(shape)
            .clickable(onClick = onClick)
            .semantics { this.selected = selected },
        shape = shape,
        color = preview.surface,
        border = BorderStroke(
            width = if (selected) 2.dp else 1.dp,
            color = if (selected) activePalette.accent else preview.line,
        ),
    ) {
        Column(
            Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // Miniature desktop layout preview (sidebar + raised card + accent bar)
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(34.dp)
                    .background(preview.background)
                    .border(1.dp, preview.line)
                    .padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Box(
                    Modifier
                        .width(18.dp)
                        .height(28.dp)
                        .background(preview.sidebar),
                )
                Column(
                    Modifier
                        .weight(1f)
                        .height(28.dp)
                        .background(preview.raised)
                        .padding(4.dp),
                    verticalArrangement = Arrangement.SpaceBetween,
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth(0.75f)
                            .height(5.dp)
                            .background(preview.text.copy(alpha = 0.7f)),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                        Box(
                            Modifier
                                .width(22.dp)
                                .height(6.dp)
                                .background(preview.accent),
                        )
                        Box(
                            Modifier
                                .width(14.dp)
                                .height(6.dp)
                                .background(preview.muted.copy(alpha = 0.45f)),
                        )
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = preset.label,
                    style = MaterialTheme.typography.labelLarge,
                    color = preview.text,
                    fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Box(
                    Modifier
                        .size(10.dp)
                        .clip(CircleShape)
                        .background(preview.accent),
                )
            }
        }
    }
}
