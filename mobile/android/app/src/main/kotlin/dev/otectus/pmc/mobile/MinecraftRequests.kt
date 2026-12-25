package dev.otectus.pmc.mobile

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import java.util.UUID

/**
 * One question to the desktop and the answer that belongs to it. A subject names everything the answer depends on: the
 * target, its link and permission, the chosen mod and the input. An answer to another subject is still shown but no
 * longer counts as current, and one that arrives after a newer question was asked is dropped.
 */
@Stable
internal class McQuery<T : Any> {
    var value by mutableStateOf<T?>(null); private set
    var error by mutableStateOf<String?>(null); private set
    var busy by mutableStateOf(false); private set
    private var answered by mutableStateOf("")
    private var requestId: String? = null

    /** Whether the shown answer is about [subject] as it is now, and may be attached. */
    fun current(subject: String) = value != null && error == null && !busy && answered == subject

    /** Asks [ask] about [subject]. [cancel] stops the request this replaces, or this one when the screen goes away. */
    suspend fun run(subject: () -> String, cancel: suspend (String) -> Unit, ask: suspend (String) -> T) {
        val id = UUID.randomUUID().toString(); val replaced = requestId; val asked = subject()
        requestId = id; busy = true; error = null
        replaced?.let { cancel(it) }
        val outcome = try { Result.success(ask(id)) } catch (stopped: CancellationException) {
            withContext(NonCancellable) { cancel(id) }
            if (requestId == id) { requestId = null; busy = false }
            throw stopped
        } catch (failure: Exception) { withContext(NonCancellable) { cancel(id) }; Result.failure(failure) }
        if (requestId != id) return
        requestId = null; busy = false
        if (subject() != asked) { value = null; answered = ""; return }
        value = outcome.getOrNull(); answered = if (outcome.isSuccess) asked else ""; error = outcome.exceptionOrNull()?.let { it.message ?: it.javaClass.simpleName }
    }
    /** Forgets the running request; its answer is dropped when it arrives. */
    suspend fun stop(cancel: suspend (String) -> Unit) { val id = requestId ?: return; requestId = null; busy = false; cancel(id) }
    fun clear() { requestId = null; busy = false; value = null; error = null; answered = "" }
}

/** One input of an operation, read from the schema the desktop checks it with. */
internal data class McInput(val name: String, val kind: Kind, val required: Boolean, val description: String, val options: List<String>) {
    enum class Kind { TEXT, NUMBER, FLAG, LIST, CHOICE, LINK }
    val title: String get() = name.replace(Regex("([A-Z])")) { " " + it.value.lowercase() }.replaceFirstChar(Char::uppercase)
}
/** Inputs made of records, such as proposed files, come from a conversation and have no field here. */
private fun structured(spec: JsonObject?): Boolean {
    val type = (spec?.get("type") as? JsonPrimitive)?.contentOrNull
    return type == "object" || type == "array" && ((spec?.get("items") as? JsonObject)?.get("type") as? JsonPrimitive)?.contentOrNull == "object"
}
internal fun inputsOf(schema: JsonObject): List<McInput> {
    val required = (schema["required"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.toSet()
    return (schema["properties"] as? JsonObject).orEmpty().filter { (name, raw) -> name != "verbose" && !structured(raw as? JsonObject) }.map { (name, raw) ->
        val spec = raw as? JsonObject ?: JsonObject(emptyMap())
        val options = (spec["enum"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        val kind = when {
            name.endsWith("linkId", ignoreCase = true) -> McInput.Kind.LINK
            options.isNotEmpty() -> McInput.Kind.CHOICE
            else -> when ((spec["type"] as? JsonPrimitive)?.contentOrNull) { "boolean" -> McInput.Kind.FLAG; "array" -> McInput.Kind.LIST; "integer", "number" -> McInput.Kind.NUMBER; else -> McInput.Kind.TEXT }
        }
        McInput(name, kind, name in required, (spec["description"] as? JsonPrimitive)?.contentOrNull.orEmpty(), options)
    }
}
/** The arguments a filled-in form stands for. Empty optional inputs are left out. */
internal fun argumentsOf(inputs: List<McInput>, values: Map<String, String>, selectedLink: String?): JsonObject = buildJsonObject {
    for (input in inputs) {
        val value = values[input.name]?.trim().orEmpty()
        when (input.kind) {
            McInput.Kind.LINK -> (value.ifEmpty { if (input.name == "linkId") selectedLink.orEmpty() else "" }).takeIf { it.isNotEmpty() && it != NO_LINK }?.let { put(input.name, JsonPrimitive(it)) }
            McInput.Kind.LIST -> value.split(',', '\n').map(String::trim).filter(String::isNotEmpty).takeIf { it.isNotEmpty() }?.let { put(input.name, JsonArray(it.map(::JsonPrimitive))) }
            McInput.Kind.NUMBER -> (value.toLongOrNull() ?: value.toDoubleOrNull())?.let { put(input.name, JsonPrimitive(it)) }
            McInput.Kind.FLAG -> if (value == "true") put(input.name, JsonPrimitive(true))
            McInput.Kind.CHOICE -> (value.ifEmpty { if (input.required) input.options.first() else "" }).takeIf { it.isNotEmpty() }?.let { put(input.name, JsonPrimitive(it)) }
            McInput.Kind.TEXT -> if (value.isNotEmpty()) put(input.name, JsonPrimitive(value))
        }
    }
}
internal fun missingInputs(inputs: List<McInput>, args: JsonObject) = inputs.filter { it.required && it.name !in args }
internal const val NO_LINK = "-"

/** What a profile form changed, as fields to set and fields to empty. Fields it does not show are never mentioned. */
internal fun profileChanges(before: Map<String, String>, after: Map<String, String>): Pair<Map<String, String>, List<String>> {
    val changed = after.mapValues { it.value.trim() }.filter { (key, value) -> value != before[key].orEmpty().trim() }
    return changed.filterValues(String::isNotEmpty) to changed.filterValues(String::isEmpty).keys.toList()
}
