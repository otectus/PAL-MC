package dev.otectus.pmc.mobile

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

internal enum class PmcPreset(
    val id: String,
    val label: String,
    val tagline: String,
    val isLight: Boolean = false,
    val isOriginal: Boolean = false,
) {
    Deepslate("Deepslate", "Deepslate", "Dark slate stone & diamond cyan"),
    Original("Original", "Original", "Beveled stone inventory & dusk sky", isOriginal = true),
    Stoneborn("Stoneborn", "Stoneborn", "Neutral obsidian & polished basalt"),
    Overworld("Overworld", "Overworld", "Deep moss & emerald canopy"),
    Nether("Nether", "Nether", "Crimson basalt & ember glow"),
    End("End", "End", "Void obsidian & chorus amethyst"),
    Copper("Copper", "Copper", "Warm forge timber & brushed copper"),
    Parchment("Parchment", "Parchment", "Daylight manuscript & teal ink", isLight = true),
    Classic("Classic", "Classic", "Midnight navy & grass green"),
    Minimal("Minimal", "Minimal", "Pure charcoal monochrome");

    companion object {
        fun fromId(id: String?): PmcPreset = entries.firstOrNull { it.id.equals(id, ignoreCase = true) } ?: Deepslate
    }
}

internal enum class PmcAccent(val id: String, val label: String) {
    Automatic("Automatic", "Automatic"),
    Diamond("Diamond", "Diamond"),
    Copper("Copper", "Copper"),
    Emerald("Emerald", "Emerald"),
    Amethyst("Amethyst", "Amethyst"),
    Redstone("Redstone", "Redstone");

    companion object {
        fun fromId(id: String?): PmcAccent = entries.firstOrNull { it.id.equals(id, ignoreCase = true) } ?: Automatic
    }
}

internal enum class PmcTypography(val id: String, val label: String, val detail: String) {
    Hybrid("Hybrid", "Hybrid", "Jersey 10 pixel headings, Inter body, JetBrains Mono code"),
    Classic("Classic", "Classic", "Pixel headings & UI labels with crisp transcript reading"),
    Modern("Modern", "Modern", "Inter UI & body with JetBrains Mono code");

    companion object {
        fun fromId(id: String?): PmcTypography = entries.firstOrNull { it.id.equals(id, ignoreCase = true) } ?: Hybrid
    }
}

internal data class PmcAppearance(
    val preset: PmcPreset = PmcPreset.Deepslate,
    val accent: PmcAccent = PmcAccent.Automatic,
    val saturation: Int = 100,
    val typography: PmcTypography = PmcTypography.Hybrid,
    val originalTypography: PmcTypography = PmcTypography.Classic,
) {
    val clampedSaturation: Int get() = saturation.coerceIn(0, 100)
    val effectiveTypography: PmcTypography get() = if (preset.isOriginal) originalTypography else typography
}

private val Context.pmcAppearanceDataStore by preferencesDataStore(name = "pmc_appearance")

/** Local visual theme preferences for PMC Mobile, mirroring desktop PAL for MC's Appearance settings. */
internal class PmcThemeStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private object Keys {
        val preset = stringPreferencesKey("preset")
        val accent = stringPreferencesKey("accent")
        val saturation = intPreferencesKey("saturation")
        val typography = stringPreferencesKey("typography")
        val originalTypography = stringPreferencesKey("original_typography")
    }

    val appearance: StateFlow<PmcAppearance> = appContext.pmcAppearanceDataStore.data
        .catch { emit(androidx.datastore.preferences.core.emptyPreferences()) }
        .map { prefs ->
            PmcAppearance(
                preset = PmcPreset.fromId(prefs[Keys.preset]),
                accent = PmcAccent.fromId(prefs[Keys.accent]),
                saturation = (prefs[Keys.saturation] ?: 100).coerceIn(0, 100),
                typography = PmcTypography.fromId(prefs[Keys.typography]),
                originalTypography = PmcTypography.fromId(prefs[Keys.originalTypography] ?: PmcTypography.Classic.id),
            )
        }
        .stateIn(scope, SharingStarted.Eagerly, PmcAppearance())

    fun setPreset(preset: PmcPreset) {
        scope.launch { appContext.pmcAppearanceDataStore.edit { it[Keys.preset] = preset.id } }
    }

    fun setAccent(accent: PmcAccent) {
        scope.launch { appContext.pmcAppearanceDataStore.edit { it[Keys.accent] = accent.id } }
    }

    fun setSaturation(saturation: Int) {
        val clamped = saturation.coerceIn(0, 100)
        scope.launch { appContext.pmcAppearanceDataStore.edit { it[Keys.saturation] = clamped } }
    }

    fun setTypography(typography: PmcTypography) {
        val original = appearance.value.preset.isOriginal
        scope.launch {
            appContext.pmcAppearanceDataStore.edit {
                if (original) it[Keys.originalTypography] = typography.id else it[Keys.typography] = typography.id
            }
        }
    }

    fun reset() {
        scope.launch {
            appContext.pmcAppearanceDataStore.edit {
                it[Keys.preset] = PmcPreset.Deepslate.id
                it[Keys.accent] = PmcAccent.Automatic.id
                it[Keys.saturation] = 100
                it[Keys.typography] = PmcTypography.Hybrid.id
                it[Keys.originalTypography] = PmcTypography.Classic.id
            }
        }
    }
}
