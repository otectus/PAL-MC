package dev.otectus.pmc.mobile

import androidx.compose.ui.graphics.toArgb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PmcThemeTest {
    @Test
    fun resolvesAllTenDesktopPresetsWithExpectedPolarityAndAccents() {
        assertEquals(10, PmcPreset.entries.size)
        assertEquals(6, PmcAccent.entries.size)

        val deepslate = PmcPalette.resolve(PmcPreset.Deepslate)
        assertFalse(deepslate.isLight)
        assertFalse(deepslate.isOriginal)
        assertFalse(deepslate.useDarkSystemBarIcons)
        assertEquals(0xFF14171C.toInt(), deepslate.surface.toArgb())
        assertEquals(0xFF70C5CA.toInt(), deepslate.accent.toArgb())

        val original = PmcPalette.resolve(PmcPreset.Original)
        assertTrue(original.isOriginal)
        assertTrue(original.useDarkSystemBarIcons)
        assertEquals(0xFFC6C6C6.toInt(), original.surface.toArgb())
        assertEquals(0xFF00434C.toInt(), original.accent.toArgb())
        assertEquals(0xFF18191B.toInt(), original.input.toArgb())

        val parchment = PmcPalette.resolve(PmcPreset.Parchment)
        assertTrue(parchment.isLight)
        assertTrue(parchment.useDarkSystemBarIcons)
        assertEquals(0xFFF5EFDE.toInt(), parchment.surface.toArgb())
        assertEquals(0xFF236265.toInt(), parchment.accent.toArgb())

        // Every preset builds a valid Material3 ColorScheme with distinct surface/text.
        for (preset in PmcPreset.entries) {
            val palette = PmcPalette.resolve(preset)
            val scheme = palette.toColorScheme()
            assertNotEquals("Preset ${preset.id} must contrast surface and text", scheme.surface, scheme.onSurface)
            assertNotEquals("Preset ${preset.id} must contrast primary and onPrimary", scheme.primary, scheme.onPrimary)
        }
    }

    @Test
    fun accentOverrideAdaptsForDarkLightAndOriginalThemes() {
        val darkRedstone = PmcPalette.resolve(PmcPreset.Deepslate, PmcAccent.Redstone)
        val lightRedstone = PmcPalette.resolve(PmcPreset.Parchment, PmcAccent.Redstone)
        val originalRedstone = PmcPalette.resolve(PmcPreset.Original, PmcAccent.Redstone)

        assertEquals(0xFFF89580.toInt(), darkRedstone.accent.toArgb())
        assertEquals(0xFF8E3027.toInt(), lightRedstone.accent.toArgb())
        assertEquals(0xFF7C1010.toInt(), originalRedstone.accent.toArgb())
    }

    @Test
    fun saturationDesaturatesDeterministicallyToRec709Grayscale() {
        assertEquals(0x70C5CA, PmcPalette.desaturateRgb(0x70C5CA, 100))
        val gray = PmcPalette.desaturateRgb(0x70C5CA, 0)
        val r = (gray shr 16) and 0xFF
        val g = (gray shr 8) and 0xFF
        val b = gray and 0xFF
        assertEquals(r, g)
        assertEquals(g, b)
        // 0.2126*112 + 0.7152*197 + 0.0722*202 = 23.81 + 140.89 + 14.58 = 179.29 -> 179
        assertEquals(179, r)
    }

    @Test
    fun originalPresetKeepsIndependentTypographyPreference() {
        val appearance = PmcAppearance(
            preset = PmcPreset.Original,
            typography = PmcTypography.Modern,
            originalTypography = PmcTypography.Classic,
        )
        assertEquals(PmcTypography.Classic, appearance.effectiveTypography)
        assertEquals(PmcTypography.Modern, appearance.copy(preset = PmcPreset.Deepslate).effectiveTypography)
    }
}
