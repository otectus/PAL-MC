package dev.otectus.pmc.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt

/**
 * Exact Kotlin port of desktop PAL for MC's `qml/Appearance.js` + `qml/Theme.qml` token system.
 * Covers all 10 desktop presets, 6 accents, saturation scaling (0..100%), and Hybrid/Classic/Modern typography.
 */
@Immutable
internal data class PmcPalette(
    val preset: PmcPreset,
    val background: Color,
    val sidebar: Color,
    val surface: Color,
    val raised: Color,
    val input: Color,
    val selected: Color,
    val codeSurface: Color,
    val codeKeyword: Color,
    val userBubble: Color,
    val userBubbleBorder: Color,
    val approvalSurface: Color,
    val approvalBorder: Color,
    val questionSurface: Color,
    val warningSurface: Color,
    val warningBorder: Color,
    val dangerSurface: Color,
    val dangerBorder: Color,
    val badgeSurface: Color,
    val line: Color,
    val border: Color,
    val borderStrong: Color,
    val text: Color,
    val muted: Color,
    val faint: Color,
    val accent: Color,
    val accentText: Color,
    val brightInk: Color,
    val success: Color,
    val danger: Color,
    val amber: Color,
    val warm: Color,
    val grass: Color,
    val stone: Color,
    val stoneHover: Color,
    val tileLight: Color,
    val tileEdge: Color,
    val onDark: Color,
    val cyan: Color,
    val gold: Color,
    val hoverRow: Color,
    val bevelLight: Color,
    val bevelShadow: Color,
) {
    val isLight: Boolean get() = preset.isLight
    val isOriginal: Boolean get() = preset.isOriginal
    /** True when Android system bars should use dark icons on light surface chrome. */
    val useDarkSystemBarIcons: Boolean get() = isLight || isOriginal

    fun toColorScheme(): ColorScheme = if (isLight || isOriginal) {
        val m3Outline = if (isOriginal) border else borderStrong
        val m3OutlineVariant = if (isOriginal) border else Color(0xFF645E53)
        lightColorScheme(
            primary = accent,
            onPrimary = brightInk,
            primaryContainer = if (isOriginal) raised else selected,
            onPrimaryContainer = text,
            secondary = muted,
            onSecondary = brightInk,
            secondaryContainer = badgeSurface,
            onSecondaryContainer = text,
            tertiary = amber,
            onTertiary = brightInk,
            tertiaryContainer = approvalSurface,
            onTertiaryContainer = if (isOriginal) amber else text,
            background = background,
            onBackground = text,
            surface = surface,
            onSurface = text,
            surfaceDim = background,
            surfaceBright = raised,
            surfaceContainerLowest = if (isOriginal) raised else input,
            surfaceContainerLow = sidebar,
            surfaceContainer = surface,
            surfaceContainerHigh = raised,
            surfaceContainerHighest = hoverRow,
            surfaceVariant = badgeSurface,
            onSurfaceVariant = muted,
            outline = m3Outline,
            outlineVariant = m3OutlineVariant,
            error = danger,
            onError = brightInk,
            errorContainer = dangerSurface,
            onErrorContainer = if (isOriginal) danger else text,
            inverseSurface = if (isOriginal) input else text,
            inverseOnSurface = if (isOriginal) onDark else surface,
            inversePrimary = cyan,
            surfaceTint = accent,
        )
    } else {
        darkColorScheme(
            primary = accent,
            onPrimary = brightInk,
            primaryContainer = selected,
            onPrimaryContainer = text,
            secondary = warm,
            onSecondary = brightInk,
            secondaryContainer = raised,
            onSecondaryContainer = text,
            tertiary = amber,
            onTertiary = brightInk,
            tertiaryContainer = approvalSurface,
            onTertiaryContainer = text,
            background = background,
            onBackground = text,
            surface = surface,
            onSurface = text,
            surfaceDim = background,
            surfaceBright = hoverRow,
            surfaceContainerLowest = input,
            surfaceContainerLow = surface,
            surfaceContainer = sidebar,
            surfaceContainerHigh = raised,
            surfaceContainerHighest = hoverRow,
            surfaceVariant = raised,
            onSurfaceVariant = muted,
            outline = borderStrong,
            outlineVariant = border,
            error = danger,
            onError = brightInk,
            errorContainer = dangerSurface,
            onErrorContainer = text,
            inverseSurface = text,
            inverseOnSurface = background,
            inversePrimary = selected,
            surfaceTint = accent,
        )
    }

    companion object {
        private data class PresetTuple(val surface: Int, val sidebar: Int, val raised: Int, val tint: Int)

        private val presetTuples: Map<PmcPreset, PresetTuple> = mapOf(
            PmcPreset.Deepslate to PresetTuple(0x14171C, 0x171A20, 0x20242B, 0x70C5CA),
            PmcPreset.Original to PresetTuple(0xC6C6C6, 0xC6C6C6, 0xDEDEDE, 0x00434C),
            PmcPreset.Stoneborn to PresetTuple(0x1D1E20, 0x222326, 0x292A2D, 0xC4C7C9),
            PmcPreset.Overworld to PresetTuple(0x101D1C, 0x142321, 0x1F2C28, 0x96CB89),
            PmcPreset.Nether to PresetTuple(0x201417, 0x25181C, 0x322126, 0xF89580),
            PmcPreset.End to PresetTuple(0x181521, 0x201B2B, 0x292435, 0xC1A4F5),
            PmcPreset.Copper to PresetTuple(0x1D1816, 0x231D1A, 0x302721, 0xE1AB7D),
            PmcPreset.Parchment to PresetTuple(0xF5EFDE, 0xEBE3D0, 0xFFFAEF, 0x236265),
            PmcPreset.Classic to PresetTuple(0x181C25, 0x1F2532, 0x262D38, 0x98D27F),
            PmcPreset.Minimal to PresetTuple(0x141414, 0x171717, 0x242424, 0xC5C5C5),
        )

        private val darkAccents: Map<PmcAccent, Int> = mapOf(
            PmcAccent.Diamond to 0x70C5CA,
            PmcAccent.Copper to 0xE1AB7D,
            PmcAccent.Emerald to 0x96CB89,
            PmcAccent.Amethyst to 0xC1A4F5,
            PmcAccent.Redstone to 0xF89580,
        )

        private val lightAccents: Map<PmcAccent, Int> = mapOf(
            PmcAccent.Diamond to 0x18585B,
            PmcAccent.Copper to 0x743D1B,
            PmcAccent.Emerald to 0x2A5728,
            PmcAccent.Amethyst to 0x57367D,
            PmcAccent.Redstone to 0x8E3027,
        )

        private val originalAccents: Map<PmcAccent, Int> = mapOf(
            PmcAccent.Diamond to 0x00434C,
            PmcAccent.Copper to 0x693415,
            PmcAccent.Emerald to 0x194606,
            PmcAccent.Amethyst to 0x512C71,
            PmcAccent.Redstone to 0x7C1010,
        )

        fun accentSwatch(accent: PmcAccent): Color = Color(
            0xFF000000L or (darkAccents[accent] ?: 0x70C5CA).toLong()
        )

        internal fun desaturateRgb(rgb: Int, saturation: Int): Int {
            val s = saturation.coerceIn(0, 100)
            if (s == 100) return rgb and 0xFFFFFF
            val r = (rgb shr 16) and 0xFF
            val g = (rgb shr 8) and 0xFF
            val b = rgb and 0xFF
            val gray = 0.2126 * r + 0.7152 * g + 0.0722 * b
            val nr = (gray + (r - gray) * s / 100.0).roundToInt().coerceIn(0, 255)
            val ng = (gray + (g - gray) * s / 100.0).roundToInt().coerceIn(0, 255)
            val nb = (gray + (b - gray) * s / 100.0).roundToInt().coerceIn(0, 255)
            return (nr shl 16) or (ng shl 8) or nb
        }

        private fun c(rgb: Int, saturation: Int): Color = Color(0xFF000000L or desaturateRgb(rgb, saturation).toLong())

        fun resolve(
            preset: PmcPreset,
            accent: PmcAccent = PmcAccent.Automatic,
            saturation: Int = 100,
        ): PmcPalette {
            val sat = saturation.coerceIn(0, 100)
            val tuple = presetTuples.getValue(preset)
            if (preset == PmcPreset.Original) {
                val ink = originalAccents[accent] ?: 0x00434C
                val cyanVal = darkAccents[accent] ?: 0x49F6FF
                val grassVal = originalAccents[accent] ?: 0x397809
                return PmcPalette(
                    preset = preset,
                    background = c(0xC6C6C6, sat),
                    sidebar = c(0xC6C6C6, sat),
                    surface = c(0xC6C6C6, sat),
                    raised = c(0xDEDEDE, sat),
                    input = c(0x18191B, sat),
                    selected = c(0x303030, sat),
                    codeSurface = c(0x090A0E, sat),
                    codeKeyword = c(0xFFD442, sat),
                    userBubble = c(0x171821, sat),
                    userBubbleBorder = c(0x72747C, sat),
                    approvalSurface = c(0xFFDF9B, sat),
                    approvalBorder = c(0x72430B, sat),
                    questionSurface = c(0xC8E7ED, sat),
                    warningSurface = c(0xFFE7AE, sat),
                    warningBorder = c(0x764410, sat),
                    dangerSurface = c(0xFFCECE, sat),
                    dangerBorder = c(0x861D18, sat),
                    badgeSurface = c(0xDEDEDE, sat),
                    line = c(0x686868, sat),
                    border = c(0x323232, sat),
                    borderStrong = c(0x101010, sat),
                    text = c(0x1A1A1A, sat),
                    muted = c(0x474747, sat),
                    faint = c(0x474747, sat),
                    accent = c(ink, sat),
                    accentText = c(ink, sat),
                    brightInk = c(0xFFFFFF, sat),
                    success = c(0x194606, sat),
                    danger = c(0x7C1010, sat),
                    amber = c(0x5C3400, sat),
                    warm = c(0x65284D, sat),
                    grass = c(grassVal, sat),
                    stone = c(0x686868, sat),
                    stoneHover = c(0x747474, sat),
                    tileLight = c(0xFFFFFF, sat),
                    tileEdge = c(0x101010, sat),
                    onDark = c(0xFAFAFA, sat),
                    cyan = c(cyanVal, sat),
                    gold = c(0xFFD442, sat),
                    hoverRow = c(0xB4B4B4, sat),
                    bevelLight = c(0xFFFFFF, sat),
                    bevelShadow = c(0x595959, sat),
                )
            }

            if (preset == PmcPreset.Parchment) {
                val color = lightAccents[accent] ?: tuple.tint
                return PmcPalette(
                    preset = preset,
                    background = c(0xE0D9CA, sat),
                    sidebar = c(tuple.sidebar, sat),
                    surface = c(tuple.surface, sat),
                    raised = c(tuple.raised, sat),
                    input = c(0xFFFDF5, sat),
                    selected = c(0xCBDDD5, sat),
                    codeSurface = c(0xF0E8D5, sat),
                    codeKeyword = c(0x723D22, sat),
                    userBubble = c(0xE6DECD, sat),
                    userBubbleBorder = c(0x726C61, sat),
                    approvalSurface = c(0xF4E3C6, sat),
                    approvalBorder = c(0x714400, sat),
                    questionSurface = c(0xDCE9E4, sat),
                    warningSurface = c(0xF4E3C6, sat),
                    warningBorder = c(0x714400, sat),
                    dangerSurface = c(0xF6DEDB, sat),
                    dangerBorder = c(0x912C2A, sat),
                    badgeSurface = c(0xE6DECD, sat),
                    line = c(0xB9B1A0, sat),
                    border = c(0x726C61, sat),
                    borderStrong = c(0x494337, sat),
                    text = c(0x26231D, sat),
                    muted = c(0x514B43, sat),
                    faint = c(0x5D574F, sat),
                    accent = c(color, sat),
                    accentText = c(color, sat),
                    brightInk = c(0xFFFAEF, sat),
                    success = c(0x325829, sat),
                    danger = c(0x912C2A, sat),
                    amber = c(0x714400, sat),
                    warm = c(0x723D22, sat),
                    grass = c(color, sat),
                    stone = c(tuple.raised, sat),
                    stoneHover = c(0xE0D9C9, sat),
                    tileLight = c(0xE1F2EE, sat),
                    tileEdge = c(0x507974, sat),
                    onDark = c(0x26231D, sat),
                    cyan = c(color, sat),
                    gold = c(0x714400, sat),
                    hoverRow = c(0xE0D9C9, sat),
                    bevelLight = c(0xFFFAEF, sat),
                    bevelShadow = c(0xB9B1A0, sat),
                )
            }

            // Dark PAL for MC palettes (Deepslate, Stoneborn, Overworld, Nether, End, Copper, Classic, Minimal)
            val color = darkAccents[accent] ?: tuple.tint
            return PmcPalette(
                preset = preset,
                background = c(0x101216, sat),
                sidebar = c(tuple.sidebar, sat),
                surface = c(tuple.surface, sat),
                raised = c(tuple.raised, sat),
                input = c(0x101216, sat),
                selected = c(0x22383D, sat),
                codeSurface = c(0x101216, sat),
                codeKeyword = c(0xD19E77, sat),
                userBubble = c(0x202831, sat),
                userBubbleBorder = c(0x36404B, sat),
                approvalSurface = c(0x30271D, sat),
                approvalBorder = c(0xC89468, sat),
                questionSurface = c(0x1B2B33, sat),
                warningSurface = c(0x30271D, sat),
                warningBorder = c(0xD9AF65, sat),
                dangerSurface = c(0x342125, sat),
                dangerBorder = c(0xDF807A, sat),
                badgeSurface = c(tuple.raised, sat),
                line = c(0x343A43, sat),
                border = c(0x747F8F, sat),
                borderStrong = c(0xA5ADB8, sat),
                text = c(0xE4E6E8, sat),
                muted = c(0xA5ADB8, sat),
                faint = c(0x87919F, sat),
                accent = c(color, sat),
                accentText = c(color, sat),
                brightInk = c(0x101216, sat),
                success = c(0x88B878, sat),
                danger = c(0xE68780, sat),
                amber = c(0xD9AF65, sat),
                warm = c(0xD19E77, sat),
                grass = c(color, sat),
                stone = c(tuple.raised, sat),
                stoneHover = c(0x292E36, sat),
                tileLight = c(0x365054, sat),
                tileEdge = c(0x41676B, sat),
                onDark = c(0xE4E6E8, sat),
                cyan = c(color, sat),
                gold = c(0xD9AF65, sat),
                hoverRow = c(0x292E36, sat),
                bevelLight = c(0x343A43, sat),
                bevelShadow = c(0x101216, sat),
            )
        }
    }
}

internal val LocalPmcPalette = staticCompositionLocalOf { PmcPalette.resolve(PmcPreset.Deepslate) }
internal val LocalPmcAppearance = staticCompositionLocalOf { PmcAppearance() }

// Compatibility schemes for unit tests & defaults (Deepslate night + Parchment day).
internal val Night: ColorScheme = PmcPalette.resolve(PmcPreset.Deepslate).toColorScheme()
internal val Day: ColorScheme = PmcPalette.resolve(PmcPreset.Parchment).toColorScheme()

internal val PmcPixelFont by lazy { FontFamily(Font(R.font.jersey10_regular)) }
internal val PmcSansFont by lazy { FontFamily(Font(R.font.inter_regular)) }
internal val PmcMonoFont by lazy { FontFamily(Font(R.font.jetbrains_mono_regular)) }

/** Spacing, control anatomy and window constraints shared by every destination. */
internal object PALLayout {
    val none = 0.dp
    val hairline = 1.dp
    val focusStroke = 2.dp
    val tight = 4.dp
    val small = 8.dp
    val groupGap = 12.dp
    val gutter = 16.dp
    val inset = 20.dp
    val sectionGap = 24.dp
    val spacious = 32.dp

    val iconSmall = 16.dp
    val iconMedium = 20.dp
    val icon = 24.dp
    val portraitCompact = 36.dp
    val portrait = 40.dp
    val target = 48.dp
    val primaryHeight = 56.dp
    val headerHeight = 60.dp
    val brandMark = 72.dp
    val fabClearance = 96.dp
    val scanFrame = 260.dp

    val shortField = 136.dp
    val fieldWidth = 176.dp
    val statusWidth = 176.dp
    val codeEditorHeight = 120.dp
    val notesEditorHeight = 160.dp
    val comparisonHeight = 180.dp
    val desktopPreviewHeight = 360.dp
    val previewHeight = 420.dp
    val dialogBodyHeight = 480.dp
    val sheetBodyHeight = 560.dp

    val noticeWidth = 440.dp
    val formWidth = 560.dp
    val readingWidth = 720.dp
    val largeTextPhoneWidth = 500.dp
    val minimalChromeHeight = 280.dp
    val compactHeight = 420.dp
    val landscapeWidth = 440.dp
    val railWidth = 600.dp
}

/** A decorative divider. Interactive outlines use the contrast-tested scheme roles directly. */
internal val sectionDivider: Color @Composable get() = LocalPmcPalette.current.line

internal object PALShape {
    val userMessage: Shape @Composable get() = if (LocalPmcPalette.current.isOriginal) {
        RoundedCornerShape(0.dp)
    } else {
        RoundedCornerShape(topStart = 8.dp, topEnd = 8.dp, bottomStart = 8.dp, bottomEnd = 2.dp)
    }
}

internal object PALMotion {
    val feedback = androidx.compose.animation.core.tween<Color>(
        durationMillis = 120, easing = androidx.compose.animation.core.FastOutSlowInEasing)
    val disclosure = androidx.compose.animation.core.tween<androidx.compose.ui.unit.IntSize>(
        durationMillis = 160, easing = androidx.compose.animation.core.LinearOutSlowInEasing)
}

/** Fixed roles for the camera, machine-readable codes, and user-applied image marks. */
internal object PALMedia {
    val backdrop = Color.Black
    val onBackdrop = Color.White
    val scannerOverlay = backdrop.copy(alpha = .84f)
    val annotationPrimary = Color(0xFFE53935)
    val annotationHighlight = Color(0xFFFDD835)
}

internal val terminalType: TextStyle
    @Composable get() = TextStyle(
        fontFamily = PmcMonoFont,
        fontSize = 13.sp,
        lineHeight = 17.sp,
    )

private fun buildPmcTypography(mode: PmcTypography, original: Boolean): Typography {
    val heading = if (mode == PmcTypography.Modern) PmcSansFont else PmcPixelFont
    val titleSub = if (mode == PmcTypography.Classic) PmcPixelFont else PmcSansFont
    val body = PmcSansFont
    val label = if (mode == PmcTypography.Classic && original) PmcPixelFont else PmcSansFont
    val pixelScale = mode != PmcTypography.Modern
    return Typography().run {
        copy(
            headlineLarge = headlineLarge.copy(
                fontFamily = heading,
                fontSize = if (pixelScale) 34.sp else 28.sp,
                lineHeight = if (pixelScale) 38.sp else 34.sp,
                letterSpacing = if (pixelScale) 0.4.sp else (-0.5).sp,
                fontWeight = if (pixelScale) FontWeight.Normal else FontWeight.SemiBold,
            ),
            headlineSmall = headlineSmall.copy(
                fontFamily = heading,
                fontSize = if (pixelScale) 28.sp else 24.sp,
                lineHeight = if (pixelScale) 32.sp else 30.sp,
                letterSpacing = if (pixelScale) 0.3.sp else (-0.3).sp,
                fontWeight = if (pixelScale) FontWeight.Normal else FontWeight.SemiBold,
            ),
            titleLarge = titleLarge.copy(
                fontFamily = heading,
                fontSize = if (pixelScale) 26.sp else 21.sp,
                lineHeight = if (pixelScale) 30.sp else 27.sp,
                letterSpacing = if (pixelScale) 0.3.sp else (-0.2).sp,
                fontWeight = if (pixelScale) FontWeight.Normal else FontWeight.SemiBold,
            ),
            titleMedium = titleMedium.copy(
                fontFamily = titleSub,
                fontSize = if (mode == PmcTypography.Classic) 22.sp else 17.sp,
                lineHeight = if (mode == PmcTypography.Classic) 26.sp else 23.sp,
                fontWeight = if (mode == PmcTypography.Classic) FontWeight.Normal else FontWeight.SemiBold,
            ),
            titleSmall = titleSmall.copy(
                fontFamily = titleSub,
                fontSize = if (mode == PmcTypography.Classic) 19.sp else 14.sp,
                lineHeight = if (mode == PmcTypography.Classic) 23.sp else 20.sp,
                fontWeight = if (mode == PmcTypography.Classic) FontWeight.Normal else FontWeight.SemiBold,
            ),
            bodyLarge = bodyLarge.copy(fontFamily = body, fontSize = 16.sp, lineHeight = 24.sp, letterSpacing = 0.1.sp),
            bodyMedium = bodyMedium.copy(fontFamily = body, fontSize = 14.sp, lineHeight = 21.sp),
            bodySmall = bodySmall.copy(fontFamily = body, fontSize = 13.sp, lineHeight = 19.sp),
            labelLarge = labelLarge.copy(fontFamily = label, fontSize = if (label == PmcPixelFont) 18.sp else 14.sp, lineHeight = 20.sp),
            labelMedium = labelMedium.copy(fontFamily = label, fontSize = if (label == PmcPixelFont) 16.sp else 12.sp, lineHeight = 16.sp),
            labelSmall = labelSmall.copy(fontFamily = label, fontSize = if (label == PmcPixelFont) 15.sp else 11.sp, lineHeight = 15.sp, letterSpacing = 0.2.sp),
        )
    }
}

private fun buildPmcShapes(original: Boolean): Shapes = if (original) {
    Shapes(
        extraSmall = RoundedCornerShape(0.dp),
        small = RoundedCornerShape(0.dp),
        medium = RoundedCornerShape(0.dp),
        large = RoundedCornerShape(0.dp),
        extraLarge = RoundedCornerShape(0.dp),
    )
} else {
    // Crisp PAL for MC Deepslate geometry: 2dp chips, 3dp controls, 4dp cards/panels, 6dp modals.
    Shapes(
        extraSmall = RoundedCornerShape(2.dp),
        small = RoundedCornerShape(3.dp),
        medium = RoundedCornerShape(4.dp),
        large = RoundedCornerShape(6.dp),
        extraLarge = RoundedCornerShape(8.dp),
    )
}

@Composable
internal fun PALTheme(
    appearance: PmcAppearance = PmcAppearance(),
    content: @Composable () -> Unit,
) {
    val palette = remember(appearance.preset, appearance.accent, appearance.clampedSaturation) {
        PmcPalette.resolve(appearance.preset, appearance.accent, appearance.clampedSaturation)
    }
    val colorScheme = remember(palette) { palette.toColorScheme() }
    val typography = remember(appearance.effectiveTypography, palette.isOriginal) {
        buildPmcTypography(appearance.effectiveTypography, palette.isOriginal)
    }
    val shapes = remember(palette.isOriginal) { buildPmcShapes(palette.isOriginal) }

    CompositionLocalProvider(
        LocalOverscrollFactory provides null,
        LocalPmcPalette provides palette,
        LocalPmcAppearance provides appearance,
    ) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = typography,
            shapes = shapes,
            content = content,
        )
    }
}

/**
 * Panel card that renders crisp 1dp-bordered Deepslate/theme panels in modern presets, and authentic
 * 2dp beveled stone Minecraft inventory frames in the `Original` preset.
 */
@Composable
internal fun PmcCard(
    modifier: Modifier = Modifier,
    containerColor: Color = LocalPmcPalette.current.raised,
    borderColor: Color = LocalPmcPalette.current.line,
    onClick: (() -> Unit)? = null,
    contentPadding: Dp = PALLayout.gutter,
    content: @Composable ColumnScope.() -> Unit,
) {
    val palette = LocalPmcPalette.current
    if (palette.isOriginal) {
        val bevelLight = palette.bevelLight
        val bevelShadow = palette.bevelShadow
        val outline = palette.borderStrong
        val clickMod = if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier
        Box(
            modifier
                .background(containerColor)
                .border(2.dp, outline)
                .drawBehind {
                    val b = 2.dp.toPx()
                    val o = 2.dp.toPx()
                    // Top & left highlight
                    drawRect(bevelLight, Offset(o, o), Size(size.width - o * 2, b))
                    drawRect(bevelLight, Offset(o, o), Size(b, size.height - o * 2))
                    // Bottom & right shadow
                    drawRect(bevelShadow, Offset(o, size.height - o - b), Size(size.width - o * 2, b))
                    drawRect(bevelShadow, Offset(size.width - o - b, o), Size(b, size.height - o * 2))
                }
                .then(clickMod)
                .padding(contentPadding + 2.dp),
        ) {
            Column(content = content)
        }
    } else {
        val shape = MaterialTheme.shapes.medium
        val border = BorderStroke(PALLayout.hairline, borderColor)
        if (onClick != null) {
            Surface(onClick = onClick, modifier = modifier, shape = shape, color = containerColor, border = border) {
                Column(Modifier.padding(contentPadding), content = content)
            }
        } else {
            Surface(modifier = modifier, shape = shape, color = containerColor, border = border) {
                Column(Modifier.padding(contentPadding), content = content)
            }
        }
    }
}

/** Compact square/crisp status badge (e.g., MC badge, parity verdict pill, loader tag). */
@Composable
internal fun PmcBadge(
    text: String,
    modifier: Modifier = Modifier,
    containerColor: Color = LocalPmcPalette.current.selected,
    contentColor: Color = LocalPmcPalette.current.accentText,
    borderColor: Color = LocalPmcPalette.current.accent.copy(alpha = 0.55f),
) {
    Surface(
        modifier = modifier,
        shape = MaterialTheme.shapes.extraSmall,
        color = containerColor,
        border = BorderStroke(PALLayout.hairline, borderColor),
    ) {
        Text(
            text = text,
            color = contentColor,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

internal object PALBrand {
    val surface: Color @Composable get() = LocalPmcPalette.current.let { p ->
        if (p.isOriginal) Color(0xFF12172F) else p.sidebar
    }
    val onSurface: Color @Composable get() = LocalPmcPalette.current.let { p ->
        if (p.isOriginal) p.onDark else p.text
    }
}
