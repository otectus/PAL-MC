package dev.otectus.pmc.mobile

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.fragment.app.FragmentActivity
import dev.otectus.pmc.mobile.data.MobileState
import dev.otectus.pmc.mobile.data.PALRepository
import dev.otectus.pmc.mobile.data.ProviderConnection
import dev.otectus.pmc.mobile.data.providerConnections
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Explicit account/revision-bound non-chat inference over an immutable Library artifact. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProviderInferenceDialog(
    activity: FragmentActivity, repository: PALRepository, state: MobileState, sessionId: String,
    artifact: kotlinx.serialization.json.JsonObject, version: kotlinx.serialization.json.JsonObject,
    dismiss: () -> Unit, complete: (String) -> Unit,
) {
    // The conversation or operation grant can leave this phone's scope while the dialog is open.
    val session = state.sessions.firstOrNull { it.id == sessionId }
    val canRunHf = state.supports("owner.providerInference.run")
    val canRunOcr = version.str("mime") == "application/pdf" && state.supports("owner.providerInference.mistralOcr")
    if (session == null || (!canRunHf && !canRunOcr)) { LaunchedEffect(Unit) { dismiss() }; return }

    val projectRevision = state.projects.firstOrNull { it.id == session.projectId }?.revision ?: "0"
    val hf = if (canRunHf) state.providerConnections("huggingface").filter { it.revision > 0 } else emptyList()
    val mistral = if (canRunOcr) state.providerConnections("mistral").filter { it.revision > 0 } else emptyList()
    var mode by remember { mutableStateOf(if (canRunOcr && mistral.isNotEmpty()) "ocr" else if (canRunHf) "hf" else "ocr") }
    LaunchedEffect(canRunHf, canRunOcr) {
        if (mode == "ocr" && !canRunOcr && canRunHf) mode = "hf"
        else if (mode == "hf" && !canRunHf && canRunOcr) mode = "ocr"
    }
    val choices = if (mode == "ocr") mistral else hf
    var connection by remember(mode) { mutableStateOf(choices.firstOrNull()) }
    var revisionStale by remember(mode) { mutableStateOf(false) }
    LaunchedEffect(choices) {
        val current = connection
        if (current == null) {
            connection = choices.firstOrNull()
            revisionStale = false
        } else {
            val updated = choices.firstOrNull { it.id == current.id }
            if (updated == null || updated.revision != current.revision) {
                connection = null
                revisionStale = true
            }
        }
    }
    var model by remember(mode) { mutableStateOf(if (mode == "ocr") "mistral-ocr-latest" else "") }
    var task by remember { mutableStateOf("image-classification") }
    var pages by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun authority(target: ProviderConnection) = buildJsonObject {
        put("sessionId", sessionId); put("expectedSessionRevision", session.revision); put("expectedProjectRevision", projectRevision)
        put("connectionId", target.id); put("connectionRevision", target.revision)
    }
    val activeMethod = if (mode == "ocr") "owner.providerInference.mistralOcr" else "owner.providerInference.run"
    val activeSupported = if (mode == "ocr") canRunOcr else canRunHf
    val liveConnection = connection?.let { chosen -> choices.firstOrNull { it.id == chosen.id && it.revision == chosen.revision } }
    AlertDialog(onDismissRequest = { if (!busy) dismiss() }, title = { Text("Provider analysis") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            Text("The selected immutable artifact is sent to the named provider account. The operation is bound to the conversation, project, account, and their displayed revisions.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                if (canRunHf && hf.isNotEmpty()) FilterChip(mode == "hf", { mode = "hf"; connection = hf.first(); revisionStale = false; model = "" }, { Text("Hugging Face") })
                if (canRunOcr && mistral.isNotEmpty()) FilterChip(mode == "ocr", { mode = "ocr"; connection = mistral.first(); revisionStale = false; model = "mistral-ocr-latest" }, { Text("Mistral OCR") })
            }
            if (revisionStale) {
                Text("The selected account changed on the desktop. Select and review the updated revision before running.", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
            choices.forEach { route ->
                FilterChip(
                    liveConnection?.id == route.id && liveConnection.revision == route.revision,
                    { connection = route; revisionStale = false; error = null },
                    { Text("${route.name} · revision ${route.revision}") },
                )
            }
            if (mode == "hf") {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                    listOf("image-classification", "object-detection", "image-segmentation", "audio-classification", "automatic-speech-recognition", "feature-extraction").forEach { id -> FilterChip(task == id, { task = id }, { Text(id.replace('-', ' ')) }) }
                }
            } else OutlinedTextField(pages, { pages = it.filter { c -> c.isDigit() || c == ',' || c == '-' }.take(4096) }, label = { Text("Pages (optional, such as 0-4,7)") }, modifier = Modifier.fillMaxWidth())
            ModelField(model, { model = it }, stringResource(R.string.models_provider), liveConnection?.let { account ->
                if (mode == "ocr") modelSource(repository, state, "mistral", "ocr", account.id) else modelSource(repository, state, "huggingface", "inference", account.id, task)
            })
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }, confirmButton = { Button({
        val route = liveConnection ?: return@Button
        if (!state.supports(activeMethod)) { dismiss(); return@Button }
        busy = true; error = null
        scope.launch {
            val base = authority(route)
            val params = buildJsonObject {
                base.forEach { (key, value) -> put(key, value) }
                if (mode == "ocr") {
                    put("source", buildJsonObject { put("artifactId", artifact.str("id") ?: artifact.str("artifactId").orEmpty()); version.str("versionId")?.let { put("versionId", it) } })
                    if (model.isNotBlank()) put("model", model.trim()); if (pages.isNotBlank()) put("pages", pages); put("tableFormat", "markdown"); put("includeImages", true)
                } else {
                    put("task", task); put("model", model.trim()); put("inputs", buildJsonObject { put("kind", "artifacts"); put("items", buildJsonArray { add(buildJsonObject { put("artifactId", artifact.str("id") ?: artifact.str("artifactId").orEmpty()); version.str("versionId")?.let { put("versionId", it) } }) }) })
                    if (task == "feature-extraction") { put("pooling", "mean"); put("normalize", true) }
                }
            }
            try {
                signed(activity, repository, activeMethod, params, "Send this artifact to ${route.name} for provider analysis")
                complete("Provider analysis completed and its result was recorded in the conversation Library")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = failure.message
            } finally {
                busy = false
            }
        }
    }, enabled = !busy && activeSupported && liveConnection != null && !revisionStale && model.isNotBlank()) { Text(if (busy) "Running…" else "Review and run") } }, dismissButton = { TextButton(dismiss, enabled = !busy) { Text("Cancel") } })
}
