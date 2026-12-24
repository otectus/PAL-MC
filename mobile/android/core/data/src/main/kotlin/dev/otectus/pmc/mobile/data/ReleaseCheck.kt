package dev.otectus.pmc.mobile.data

import dev.otectus.pmc.mobile.protocol.WireCodec
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Stable builds follow published `mobile-vX.Y.Z` releases on `otectus/PAL-MC`. Development builds
 * (the `.debug` package) follow `mobile-dev-vX.Y.Z` snapshots, whose metadata must name this exact package.
 */
class ReleaseChannel(val development: Boolean, val packageId: String) {
    val tag = Regex(if (development) "^mobile-dev-v(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$" else "^mobile-v(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    val metadata = if (development) "mobile-development.json" else "mobile-release.json"
    fun apkNames(version: String): Set<String> = buildSet {
        if (development) {
            add("pmc-mobile-v$version-dev.apk")
            add("pmc-mobile-v$version-debug.apk")
        } else add("pmc-mobile-v$version.apk")
    }
    companion object { fun forPackage(packageId: String) = ReleaseChannel(packageId.endsWith(".debug"), packageId) }
}

data class HttpReply(val code: Int, val body: String? = null, val etag: String? = null)

interface ReleaseCache {
    fun body(page: Int): String?
    fun etag(page: Int): String?
    fun store(page: Int, body: String, etag: String?)
}

class ReleaseCheck(
    private val channel: ReleaseChannel,
    private val ownCode: Long,
    private val sdk: Int,
    private val fetch: (url: String, etag: String?) -> HttpReply,
    private val cache: ReleaseCache,
) {
    data class Candidate(val code: Long, val tag: String, val url: String, val version: String)

    fun newest(): String? {
        val candidates = mutableListOf<Candidate>()
        for (page in 1..10) {
            val reply = fetch("https://api.github.com/repos/otectus/PAL-MC/releases?per_page=50&page=$page", cache.etag(page))
            val body = when {
                reply.code == 304 -> cache.body(page) ?: error("Missing update cache")
                reply.code in 200..299 -> (reply.body ?: error("Missing update response")).also { cache.store(page, it, reply.etag) }
                else -> error("GitHub answered HTTP ${reply.code}")
            }
            val releases = WireCodec.json.parseToJsonElement(body).jsonArray
            releases.forEach { entry -> candidate(entry.jsonObject)?.let(candidates::add) }
            if (releases.size < 50) break
        }
        for (candidate in candidates.sortedByDescending { it.code }.take(10)) {
            val reply = fetch("https://github.com/otectus/PAL-MC/releases/download/${candidate.tag}/${channel.metadata}", null)
            check(reply.code in 200..299) { "Release metadata answered HTTP ${reply.code}" }
            val metadata = WireCodec.json.parseToJsonElement(reply.body ?: error("Missing release metadata")).jsonObject
            if (accepts(metadata, candidate)) return candidate.url
        }
        return null
    }

    fun candidate(value: JsonObject): Candidate? {
        if (value["draft"]?.jsonPrimitive?.booleanOrNull != false) return null
        if (!channel.development && value["prerelease"]?.jsonPrimitive?.booleanOrNull != false) return null
        val tag = value["tag_name"]?.jsonPrimitive?.contentOrNull ?: return null
        val match = channel.tag.matchEntire(tag) ?: return null
        val (major, minor, patch) = match.destructured
        val code = major.toLong() * 1_000_000 + minor.toLong() * 1_000 + patch.toLong()
        val version = "$major.$minor.$patch"
        val assets = value["assets"]?.jsonArray.orEmpty().mapNotNull { it.jsonObject["name"]?.jsonPrimitive?.contentOrNull }.toSet()
        if (assets.none { it in channel.apkNames(version) } || channel.metadata !in assets) return null
        val url = value["html_url"]?.jsonPrimitive?.contentOrNull ?: return null
        val page = "https://github.com/otectus/PAL-MC/releases/tag/$tag"
        if (url != page) return null
        return if (code > ownCode) Candidate(code, tag, page, version) else null
    }

    fun accepts(metadata: JsonObject, candidate: Candidate): Boolean {
        val protocol = metadata["protocol"] as? JsonObject ?: return false
        if (metadata["packageId"]?.jsonPrimitive?.contentOrNull != channel.packageId || metadata["versionCode"]?.jsonPrimitive?.longOrNull != candidate.code || metadata["versionName"]?.jsonPrimitive?.contentOrNull != candidate.version) return false
        if (channel.development && metadata["development"]?.jsonPrimitive?.booleanOrNull != true) return false
        if ((metadata["minSdk"]?.jsonPrimitive?.intOrNull ?: Int.MAX_VALUE) > sdk || protocol["major"]?.jsonPrimitive?.intOrNull != 1 ||
            (protocol["minMinor"]?.jsonPrimitive?.intOrNull ?: Int.MAX_VALUE) > 0 || (protocol["maxMinor"]?.jsonPrimitive?.intOrNull ?: -1) < 0) return false
        val apk = metadata["apk"] as? JsonObject ?: return false
        return apk["name"]?.jsonPrimitive?.contentOrNull in channel.apkNames(candidate.version) && apk["sha256"]?.jsonPrimitive?.contentOrNull?.matches(Regex("[a-fA-F0-9]{64}")) == true
    }
}
