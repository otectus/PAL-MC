package dev.otectus.pmc.mobile.protocol

import kotlinx.serialization.Serializable

@Serializable
data class DestinationPolicy(
    val remote: Boolean = false,
    val cloud: Boolean = false,
)

@Serializable
data class ModSubproject(
    val name: String,
    val path: String,
    val loader: String,
    val mcVersion: String? = null,
    val loaderVersion: String? = null,
    val modIds: List<String> = emptyList(),
)

@Serializable
data class TargetIdentity(
    val schema: Int = 1,
    val rootPath: String,
    val kind: String,
    val loader: String,
    val loaderVersion: String? = null,
    val mcVersion: String? = null,
    val modId: String? = null,
    val modIds: List<String> = emptyList(),
    val displayName: String? = null,
    val version: String? = null,
    val packFormat: Int? = null,
    val javaVersion: Int? = null,
    val subprojects: List<ModSubproject> = emptyList(),
    val markers: List<String> = emptyList(),
    val optionalDeps: List<String> = emptyList(),
    val confidence: String = "none",
    val notes: List<String> = emptyList(),
)

@Serializable
data class LinkGrant(
    val id: String,
    val sourceCwd: String,
    val targetPath: String,
    val dev: Long = 0,
    val ino: Long = 0,
    val access: String = "read_only",
    val policy: DestinationPolicy = DestinationPolicy(),
    val targetKind: String = "general_folder",
    val label: String = "",
    val created: Long = 0,
    val updated: Long = 0,
    val status: String? = null,
)

@Serializable
data class ParityArtifact(
    val path: String,
    val fileName: String,
    val size: Long,
    val mtimeMs: Double = 0.0,
    val sha256: String,
    val modIds: List<String> = emptyList(),
    val version: String? = null,
    val loader: String = "unknown",
    val staleSidecar: Boolean? = null,
    val sidecarExpectedSha256: String? = null,
    val auxiliaryReason: String? = null,
)

@Serializable
data class StrayModJar(
    val fileName: String,
    val path: String,
    val reason: String,
    val sha256: String,
)

@Serializable
data class LogCorrelation(
    val status: String,
    val logPath: String? = null,
    val logMtimeMs: Double? = null,
    val modsDirMtimeMs: Double? = null,
    val evidence: List<String> = emptyList(),
)

@Serializable
data class OptionalDependencyStatus(
    val modId: String,
    val optionalStatus: String,
)

@Serializable
data class ParityReport(
    val schema: Int = 1,
    val checkedAt: Long = 0,
    val modRoot: String,
    val packRoot: String,
    val modId: String? = null,
    val gitBranch: String? = null,
    val gitDirty: Boolean? = null,
    val gitDirtyFiles: List<String> = emptyList(),
    val verdict: String,
    val summary: String,
    val builtArtifacts: List<ParityArtifact> = emptyList(),
    val auxiliaryArtifacts: List<ParityArtifact> = emptyList(),
    val installedArtifacts: List<ParityArtifact> = emptyList(),
    val strayModJars: List<StrayModJar> = emptyList(),
    val logCorrelation: LogCorrelation,
    val optionalDependencies: List<OptionalDependencyStatus> = emptyList(),
    val staleAgainstTestedSha: Boolean? = null,
    val notes: List<String> = emptyList(),
)

@Serializable
data class ResourceLayerEntry(
    val sourceKind: String,
    val sourceName: String,
    val sourcePath: String,
    val entryPath: String,
    val orderIndex: Int? = null,
    val enabled: Boolean? = null,
    val sha256: String,
    val size: Long,
    val packFormat: Int? = null,
    val replace: Boolean? = null,
    val tagValues: List<String> = emptyList(),
    val syntaxNote: String? = null,
)

@Serializable
data class ProgrammaticHook(
    val kind: String,
    val file: String,
    val line: Int,
    val snippet: String,
)

@Serializable
data class ResourceResolution(
    val schema: Int = 1,
    val checkedAt: Long = 0,
    val targetRoot: String,
    val resourceId: String,
    val namespace: String,
    val domain: String,
    val normalizedPath: String,
    val isTag: Boolean = false,
    val semantics: String = "override",
    val orderSource: String = "unknown",
    val confidence: String = "unknown",
    val winner: ResourceLayerEntry? = null,
    val layers: List<ResourceLayerEntry> = emptyList(),
    val mergedTagValues: List<String>? = null,
    val programmaticHooks: List<ProgrammaticHook> = emptyList(),
    val packFormatWarnings: List<String> = emptyList(),
    val runtimeCheckHint: String? = null,
    val notes: List<String> = emptyList(),
)

@Serializable
data class MinecraftStatus(
    val enabled: Boolean = true,
    val workerRunning: Boolean = false,
    val indexPath: String? = null,
    val indexBytes: Long = 0,
    val linkCount: Int = 0,
    val cachedJars: Int = 0,
)

@Serializable
data class MinecraftProfile(
    val schema: Int = 1,
    val label: String? = null,
    val defaultMcVersion: String? = null,
    val defaultLoader: String? = null,
    val defaultPackRoot: String? = null,
    val notes: String? = null,
    val conventions: List<String>? = null,
    val aliases: Map<String, String>? = null,
    val firstPartyAuthors: List<String>? = null,
    val thirdPartyReadOnlyGuard: Boolean? = null,
)

@Serializable
data class MinecraftProfileResponse(
    val profile: MinecraftProfile? = null,
    val path: String = "",
    val warning: String? = null,
)

@Serializable
data class MinecraftSettingsSummary(
    val enabled: Boolean = true,
)

object MinecraftEvidenceFencer {
    /** Wraps JSON evidence identically to desktop MinecraftPane.qml so untrusted metadata stays fenced. */
    fun fence(label: String, json: String): String {
        val safe = json.replace("</pal_mc_evidence>", "<\\/pal_mc_evidence>")
        return "$label\n<pal_mc_evidence>\n$safe\n</pal_mc_evidence>"
    }
}
