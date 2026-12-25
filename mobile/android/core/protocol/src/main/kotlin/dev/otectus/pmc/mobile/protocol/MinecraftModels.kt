package dev.otectus.pmc.mobile.protocol

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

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
    val reportId: String? = null,
)

/** A list the desktop shortened to fit one answer; `mc.page` reads the rest. */
@Serializable
data class ReportOmission(val field: String, val returned: Int = 0, val total: Int = 0)


@Serializable
data class LinkGrant(
    val id: String,
    val sourceCwd: String,
    val targetPath: String,
    val access: String = "read_only",
    val policy: DestinationPolicy = DestinationPolicy(),
    val targetKind: String = "general_folder",
    val label: String = "",
    val created: Long = 0,
    val updated: Long = 0,
    val status: String? = null,
    val revision: Long = 0,
    val selected: Boolean = false,
) {
    val name: String get() = label.ifBlank { targetPath.substringAfterLast('/') }
}

/** Where models may process a target, narrowest first. A phone's own access is decided separately. */
enum class LinkSharing(val policy: DestinationPolicy) {
    LOCAL(DestinationPolicy(remote = false, cloud = false)),
    SERVER(DestinationPolicy(remote = true, cloud = false)),
    HOSTED(DestinationPolicy(remote = true, cloud = true));

    companion object {
        /** A policy this app does not know is shown as the narrowest one that covers what it allows. */
        fun of(policy: DestinationPolicy) = when { policy.cloud -> HOSTED; policy.remote -> SERVER; else -> LOCAL }
    }
}

@Serializable
data class LinkDefaults(val policy: DestinationPolicy = DestinationPolicy(), val phones: String = "")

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
    val module: String? = null,
    val hashState: String? = null,
    val excluded: String? = null,
)

@Serializable
data class ParityCheck(val result: String = "unknown", val reason: String = "")

@Serializable
data class ParityChecks(
    val installedMatchesBuild: ParityCheck = ParityCheck(),
    val buildMatchesSource: ParityCheck = ParityCheck(),
    val testedHashMatches: ParityCheck = ParityCheck(),
    val launchLoaded: ParityCheck = ParityCheck(),
)

@Serializable
data class ParityChoice(val modId: String, val loader: String = "unknown", val module: String = "", val fileName: String = "")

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
    val checks: ParityChecks? = null,
    val otherArtifacts: List<ParityArtifact> = emptyList(),
    val choices: List<ParityChoice> = emptyList(),
    val reportId: String? = null,
    val omissions: List<ReportOmission> = emptyList(),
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
    val state: String? = null,
    val basis: String? = null,
    val problem: String? = null,
)

@Serializable
data class ProgrammaticHook(
    val kind: String,
    val file: String,
    val line: Int,
    val snippet: String,
    val relevant: Boolean = true,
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
    val reportId: String? = null,
    val omissions: List<ReportOmission> = emptyList(),
)

/** One target a report read. */
@Serializable
data class ReportSubject(val role: String = "", val label: String = "")
data class ReportStep(val title: String, val verdict: String, val summary: String, val reportId: String)

/** The shape every deeper analysis shares. */
@Serializable
data class EvidenceSpan(val target: String? = null, val path: String = "", val member: String? = null, val line: Int? = null, val excerpt: String? = null) {
    val place: String get() = listOfNotNull(target, path).joinToString(" › ") + member?.let { "!/$it" }.orEmpty() + line?.let { ":$it" }.orEmpty()
}

@Serializable
data class ReportFinding(val rule: String = "", val severity: String = "info", val confidence: String = "possible", val title: String, val detail: String? = null, val evidence: List<EvidenceSpan> = emptyList(), val next: String? = null, val fingerprint: String? = null)

@Serializable
data class ReportTable(val id: String = "", val title: String = "", val columns: List<String> = emptyList(), val rows: List<List<String>> = emptyList(), val total: Int = 0)

@Serializable
data class AnalysisReport(
    val operation: String = "",
    val verdict: String = "",
    val confidence: String = "unknown",
    val summary: String = "",
    val findings: List<ReportFinding> = emptyList(),
    /** Marked as intended by the user; they count again when the files behind them change. */
    val intended: List<ReportFinding> = emptyList(),
    val tables: List<ReportTable> = emptyList(),
    val limitations: List<String> = emptyList(),
    val next: List<String> = emptyList(),
    val reportId: String? = null,
    val omissions: List<ReportOmission> = emptyList(),
    val checkedAt: Long? = null,
    val targets: List<ReportSubject> = emptyList(),
    val data: JsonObject? = null,
) {
    /** The reports an answer was put together from, when it is one. */
    val steps: List<ReportStep> get() = (data?.get("steps") as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.map { step ->
        fun text(key: String) = (step[key] as? JsonPrimitive)?.contentOrNull.orEmpty()
        ReportStep(text("title"), text("verdict"), text("summary"), text("reportId"))
    }
    /** The same report after the user marked or unmarked one finding. */
    fun marked(fingerprint: String, pinned: Boolean): AnalysisReport {
        val all = findings + intended
        val kept = intended.mapNotNull { it.fingerprint }.toSet().let { if (pinned) it + fingerprint else it - fingerprint }
        return copy(findings = all.filter { it.fingerprint == null || it.fingerprint !in kept }, intended = all.filter { it.fingerprint != null && it.fingerprint in kept })
    }
    /** What blocks a conclusion comes first. */
    val ranked: List<ReportFinding> get() = findings.sortedBy { when (it.severity) { "error" -> 0; "warning" -> 1; else -> 2 } }
}

/** One operation of the desktop's catalog; its form is built from [input], the schema the desktop checks. */
@Serializable
data class MinecraftOperation(val name: String, val title: String = "", val description: String = "", val core: Boolean = false, val group: String = "", val input: JsonObject = JsonObject(emptyMap()))

@Serializable
data class AttachedEvidence(val ref: JsonObject, val summary: String = "", val problem: String = "")

@Serializable
data class MinecraftStatus(
    val enabled: Boolean = true,
    val workerRunning: Boolean = false,
    val indexPath: String? = null,
    val indexBytes: Long = 0,
    val linkCount: Int = 0,
    val cachedJars: Int = 0,
    /** Recorded builds with PAL's own Gradle files; only an owner's phone is told. */
    val builds: MinecraftBuildStorage? = null,
)

@Serializable
data class MinecraftBuildStorage(val bytes: Long = 0, val receipts: Int = 0)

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
    val copyConventions: JsonObject? = null,
    val optionalToolAdapters: Map<String, String>? = null,
)

@Serializable
data class MinecraftProfileResponse(
    val profile: MinecraftProfile? = null,
    val path: String = "",
    val warning: String? = null,
    val revision: String? = null,
    val unreadable: Boolean = false,
    val previousAvailable: Boolean = false,
)

@Serializable
data class MinecraftSettingsSummary(
    val enabled: Boolean = true,
)
