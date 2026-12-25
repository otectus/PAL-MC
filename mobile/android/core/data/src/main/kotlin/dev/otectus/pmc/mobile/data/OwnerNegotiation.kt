package dev.otectus.pmc.mobile.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Device roles: after welcome, a client tells a desktop that supports roles which features it
 * understands. A phone the desktop gave full access acts as the owner only once its client declared
 * `owner.policy.v1`; the desktop answers with the role and the operations that role may call.
 */
object OwnerNegotiation {
    const val FEATURE = "owner.policy.v1"
    const val MINECRAFT_FEATURE = "minecraft.v1"
    const val MINECRAFT_ANALYSIS_FEATURE = "minecraft.analysis.v1"
    const val OWNER = "owner"
    /** What PMC Mobile implements: owner policy, Minecraft workspace intelligence, remote Workbench, verified transfers, owner settings, terminals, provider inference and provider bridge. */
    val CLIENT_FEATURES = listOf(
        FEATURE,
        MINECRAFT_FEATURE,
        MINECRAFT_ANALYSIS_FEATURE,
        "workbench.remote.v1",
        "artifacts.transfer.v1",
        "settings.owner.v1",
        "terminal.v1",
        "provider.inference.v1",
        "provider.bridge.v1",
    )
    data class Negotiated(val role: String, val operations: Set<String>, val access: JsonObject?)
    fun parse(result: JsonObject): Negotiated? {
        val operations = (result["operations"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.toSet() ?: return null
        val role = (result["role"] as? JsonPrimitive)?.contentOrNull?.takeIf { it in setOf("owner", "limited", "observer") } ?: return null
        return Negotiated(role, operations, result["access"] as? JsonObject)
    }
}
