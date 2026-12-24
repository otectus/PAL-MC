@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package dev.otectus.pmc.mobile

import androidx.compose.ui.res.stringResource
import android.content.Intent
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Velocity
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.otectus.pmc.mobile.data.PALRepository
import dev.otectus.pmc.mobile.data.MobileState
import dev.otectus.pmc.mobile.data.runsWithoutAccount
import dev.otectus.pmc.mobile.data.traits
import dev.otectus.pmc.mobile.data.ModelSearch
import dev.otectus.pmc.mobile.protocol.ModelOption
import dev.otectus.pmc.mobile.protocol.Project
import dev.otectus.pmc.mobile.protocol.Session
import dev.otectus.pmc.mobile.protocol.WireCodec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit
import java.io.InputStream
import java.io.ByteArrayOutputStream

/** Stops a scrollable child at its own vertical bounds instead of flinging its parent sheet. */
private object ExpandedSheetEdgeConnection : NestedScrollConnection {
    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource) =
        Offset(x = 0f, y = available.y)

    override suspend fun onPostFling(consumed: Velocity, available: Velocity) =
        Velocity(x = 0f, y = available.y)
}

internal fun Modifier.consumeExpandedSheetEdgeScroll(): Modifier = nestedScroll(ExpandedSheetEdgeConnection)

/**
 * Consistent full-height treatment for secondary tasks. The bounded inner column avoids an
 * over-wide form on tablets while the scrolling body and fixed action area remain usable in
 * landscape, with the keyboard open, and at large font scales. When available height is short,
 * the chrome joins the scroll so content and actions cannot crowd each other out.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AncillarySheetScaffold(
    title: String,
    subtitle: String? = null,
    busy: Boolean,
    onDismiss: () -> Unit,
    action: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val working by rememberUpdatedState(busy)
    ModalBottomSheet(
        onDismissRequest = { if (!working) onDismiss() },
        // A busy sheet cannot be closed, so it cannot be swiped away either: hidden but not closed, it would lie over the
        // app unseen and take every touch.
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != SheetValue.Hidden || !working }),
        sheetGesturesEnabled = !busy,
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        AncillarySheetLayout(
            title = title,
            subtitle = subtitle,
            busy = busy,
            onDismiss = onDismiss,
            action = action,
            modifier = Modifier.fillMaxWidth().imePadding().fillMaxHeight(0.94f).consumeExpandedSheetEdgeScroll(),
            content = content,
        )
    }
}

/** The shared responsive sheet layout, separated from its modal window for geometry testing. */
@Composable
internal fun AncillarySheetLayout(
    title: String,
    subtitle: String? = null,
    busy: Boolean,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    action: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val padding = PALLayout.gutter
    val spacing = PALLayout.groupGap
    val touchTarget = PALLayout.target
    @Composable fun Header() {
        Row(
            Modifier.fillMaxWidth().padding(start = padding, end = PALLayout.small, bottom = PALLayout.small),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f).semantics { heading() }, verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                Text(title, style = MaterialTheme.typography.headlineSmall)
                subtitle?.takeIf(String::isNotBlank)?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            TextButton(onDismiss, enabled = !busy, modifier = Modifier.heightIn(min = touchTarget)) { Text(stringResource(R.string.action_close)) }
        }
    }
    @Composable fun Footer() {
        if (action != null) {
            HorizontalDivider()
            Row(
                Modifier.fillMaxWidth().padding(horizontal = padding, vertical = PALLayout.small),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
                content = action,
            )
        }
    }
    BoxWithConstraints(modifier.semantics { paneTitle = title }) {
        val compact = maxHeight < PALLayout.compactHeight
        // This scroll offset belongs to the content, not to either layout mode. Insets can move
        // a sheet across the compact breakpoint while a fling or IME animation is in progress;
        // separate states reset the visible content as the scrollable moves from the body to the
        // whole sheet and make the lower edge appear to jump.
        val scroll = rememberScrollState()
        // Keep the fields in the same composition when IME insets change. Replacing the body at
        // the height breakpoint disposes its focused editor and closes the keyboard. The same
        // scroll state also preserves its position across that modifier handoff.
        Column(Modifier.fillMaxHeight().widthIn(max = PALLayout.readingWidth).fillMaxWidth()
            .align(Alignment.TopCenter).then(if (compact) Modifier.verticalScroll(scroll) else Modifier)) {
            Header()
            HorizontalDivider()
            Column(Modifier.fillMaxWidth().then(if (compact) Modifier else Modifier.weight(1f).verticalScroll(scroll))
                .padding(padding), verticalArrangement = Arrangement.spacedBy(spacing), content = content)
            Footer()
        }
    }
}

@Composable
internal fun AncillarySection(
    title: String,
    detail: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.medium,
        tonalElevation = PALLayout.hairline,
    ) {
        Column(Modifier.padding(PALLayout.gutter), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            Column(Modifier.semantics { heading() }, verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                detail?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
            content()
        }
    }
}

@Composable
internal fun AncillaryFeedback(message: String, error: Boolean = false) {
    Surface(
        Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
        color = if (error) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.secondaryContainer,
        contentColor = if (error) MaterialTheme.colorScheme.onErrorContainer else MaterialTheme.colorScheme.onSecondaryContainer,
        shape = MaterialTheme.shapes.medium,
    ) { Text(message, Modifier.padding(PALLayout.groupGap), style = MaterialTheme.typography.bodyMedium) }
}

/** source=null opens authorized native history; source!=null creates an editable handoff draft. */
@Composable
fun SessionTransferSheet(repository: PALRepository, state: MobileState, activity: FragmentActivity, source: Session?, onDismiss: () -> Unit, onCreated: (String) -> Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    var projectId by rememberSaveable(source?.id) { mutableStateOf(source?.projectId ?: state.projects.firstOrNull()?.id.orEmpty()) }
    // A handoff names no account, so only a provider that runs without one can take it.
    val providers = state.providers.keys.filter(state::runsWithoutAccount)
    var provider by rememberSaveable(source?.id) { mutableStateOf(providers.firstOrNull().orEmpty()) }
    var model by rememberSaveable(source?.id) { mutableStateOf("") }; var models by remember { mutableStateOf(emptyList<ModelOption>()) }
    var preview by remember { mutableStateOf<JsonObject?>(null) }; var draft by rememberSaveable(source?.id) { mutableStateOf("") }
    var history by remember { mutableStateOf(emptyList<JsonObject>()) }; var historyId by rememberSaveable(source?.id) { mutableStateOf("") }
    var stopped by rememberSaveable(source?.id) { mutableStateOf(false) }; var busy by remember { mutableStateOf(false) }; var modelLoading by remember { mutableStateOf(false) }; var error by remember { mutableStateOf<String?>(null) }
    // Desktop history can come from Codex or, with a desktop that offers it, Claude Code.
    val historyProviders = if (state.has("history.claude")) listOf("codex" to "Codex", "claude" to strings.getString(R.string.sheet_claude_code)) else listOf("codex" to "Codex")
    var historyProvider by rememberSaveable(source?.id) { mutableStateOf("codex") }
    val projectIds = state.projects.map(Project::id); val sessionIds = state.sessions.map(Session::id)
    LaunchedEffect(state.cacheEpoch) { preview = null; draft = ""; history = emptyList(); historyId = ""; stopped = false; error = null }
    LaunchedEffect(sessionIds) { if (source != null && source.id !in sessionIds) { preview = null; draft = ""; onDismiss() } }
    LaunchedEffect(projectIds) { if (projectId !in projectIds) projectId = projectIds.firstOrNull().orEmpty() }
    LaunchedEffect(source?.id, if (source == null) projectId else null, if (source == null) historyProvider else null, state.cacheEpoch) {
        busy = true; error = null
        runCatching {
            if (source != null) (repository.read("sessions.handoffPreview", buildJsonObject { put("sessionId", source.id) }) as JsonObject).let { preview = it; if (draft.isBlank()) draft = it.str("draft").orEmpty() }
            else repository.read("sessions.history", buildJsonObject { put("projectId", projectId); if (historyProvider != "codex") put("provider", historyProvider) }).let { value -> history = (value as JsonObject).list("items"); if (history.none { it.str("id") == historyId }) historyId = "" }
        }.onFailure { error = it.message }; busy = false
    }
    var unlisted by remember { mutableStateOf(false) }
    LaunchedEffect(provider) {
        if (source != null && provider.isNotEmpty()) {
            modelLoading = true
            try {
                val catalog = repository.modelCatalog(provider); models = catalog.models; unlisted = catalog.unlisted
                // A provider that needs a model gets one chosen for it; a typed ID is kept.
                if (models.none { option -> option.id == model.trim() } && !(state.traits(provider).customModel && model.isNotBlank()))
                    model = if (state.traits(provider).modelRequired) models.firstOrNull { option -> option.isDefault }?.id ?: models.firstOrNull()?.id.orEmpty() else ""
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (failure: Exception) { error = failure.message }
            finally { modelLoading = false }
        }
    }
    // MOB-004: the destination's model follows the provider's rules: required, listed, or typed.
    val destination = state.traits(provider)
    val modelReady = !destination.modelRequired || models.any { it.id == model.trim() } || destination.customModel && dev.otectus.pmc.mobile.data.ModelIds.error(model) == null
    val working = busy || modelLoading
    AncillarySheetScaffold(
        title = if (source == null) stringResource(R.string.sheet_desktop_history) else stringResource(R.string.sheet_hand_off_conversation),
        subtitle = if (source == null) stringResource(R.string.sheet_continue_a_stopped_external_thread) else stringResource(R.string.sheet_create_an_editable_draft_for_another_provider),
        busy = working,
        onDismiss = onDismiss,
        action = { Button(onClick = {
            busy = true; error = null
            val method = if (source == null) "sessions.import" else "sessions.handoffCreate"
            val params = buildJsonObject { if (source == null) { put("historyId", historyId); put("externalWriterStopped", true) } else { put("sourceSessionId", source.id); put("sourceDigest", preview?.get("sourceDigest") ?: JsonNull); put("draft", draft); put("projectId", projectId); put("provider", provider); put("model", model.trim()); put("tools", false) } }
            signedReview(activity, repository, method, params, if (source == null) strings.getString(R.string.sheet_import_this_desktop_thread) else strings.getString(R.string.sheet_create_this_handoff_draft), { value -> busy = false; onCreated((value as JsonObject).str("id") ?: error(strings.getString(R.string.auth_the_action_failed))) }, { error = it; busy = false }, projectId)
        }, modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target),
            enabled = !working && projectId.isNotBlank() && if (source == null) stopped && historyId.isNotBlank() else preview != null && draft.isNotBlank() && provider.isNotBlank() && modelReady
        ) { Text(if (source == null) stringResource(R.string.sheet_review_import) else stringResource(R.string.sheet_create_draft)) } },
    ) {
        Text(if (source == null) stringResource(R.string.sheet_import_a_stopped_conversation_from_an_approved_project) else stringResource(R.string.sheet_review_the_last_eight_conversation_messages_this_creates))
        source?.let { original ->
            val project = state.projects.firstOrNull { it.id == original.projectId }
            AncillarySection(stringResource(R.string.sheet_source), stringResource(R.string.sheet_the_conversation_being_handed_off)) {
                Text(project?.name ?: original.title, fontWeight = FontWeight.SemiBold)
                SelectionContainer { Text(project?.path ?: original.project ?: stringResource(R.string.desktop_path_unavailable), style = MaterialTheme.typography.bodySmall) }
                if (original.provider == "ollama") Text(stringResource(R.string.mobile_ollama, original.ollamaHost.ifBlank { state.settings.str("ollamaHost") ?: strings.getString(R.string.mobile_host_unavailable) }), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        AncillarySection(stringResource(R.string.sheet_destination_project), stringResource(R.string.sheet_the_approved_project_that_will_own_the_conversation)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                state.projects.forEach { project -> FilterChip(projectId == project.id, { projectId = project.id }, { Column { Text(project.name); Text(project.path ?: stringResource(R.string.desktop_path_unavailable), style = MaterialTheme.typography.labelSmall) } }, enabled = !working) }
            }
            state.projects.firstOrNull { it.id == projectId }?.let { project -> SelectionContainer { Text(project.path ?: stringResource(R.string.desktop_path_unavailable), style = MaterialTheme.typography.bodySmall) } }
        }
        if (source != null) {
            AncillarySection(stringResource(R.string.sheet_provider_and_model), stringResource(R.string.sheet_where_the_handoff_draft_will_continue)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) { providers.forEach { value -> FilterChip(provider == value, { provider = value }, { Text(state.traits(value).label) }, enabled = !working) } }
                if (provider == "ollama") Text(stringResource(R.string.sheet_ollama_destination, state.settings.str("ollamaHost") ?: strings.getString(R.string.mobile_host_unavailable)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                    if (!destination.modelRequired) FilterChip(model.isBlank(), { model = "" }, { Text(stringResource(R.string.sheet_provider_default_model)) }, enabled = !working)
                    if (models.size <= ModelSearch.SHORT) models.forEach { option -> FilterChip(model.trim() == option.id, { model = option.id }, { Text(option.displayName + if (option.cloud) stringResource(R.string.sheet_cloud) else "") }, enabled = !working) }
                }
                if (models.size > ModelSearch.SHORT) ModelChoices(models, model.trim(), !working) { option -> model = option.id }
                if (unlisted) Text(stringResource(R.string.sheet_this_endpoint_doesnt_list_its_models_enter_the), style = MaterialTheme.typography.bodySmall)
                if (destination.customModel) OutlinedTextField(model, { model = it.take(dev.otectus.pmc.mobile.data.ModelIds.MAX_LENGTH + 64) }, label = { Text(stringResource(R.string.mobile_model_id)) }, singleLine = true,
                    enabled = !working, isError = model.isNotEmpty() && models.none { it.id == model.trim() } && dev.otectus.pmc.mobile.data.ModelIds.error(model) != null, modifier = Modifier.fillMaxWidth())
            }
            AncillarySection(stringResource(R.string.sheet_draft), stringResource(R.string.sheet_review_and_edit_before_creating_it)) {
                if (preview?.isTrue("shortened") == true) AncillaryFeedback(stringResource(R.string.sheet_some_source_text_is_shortened_check_and_edit))
                OutlinedTextField(draft, { draft = it.take(100000) }, label = { Text(stringResource(R.string.sheet_handoff_draft)) }, minLines = 5, maxLines = 12, enabled = !working, modifier = Modifier.fillMaxWidth())
            }
        } else {
            AncillarySection(stringResource(R.string.sheet_external_thread), stringResource(R.string.sheet_choose_one_stopped_thread_to_continue)) {
                if (historyProviders.size > 1) FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) { historyProviders.forEach { (id, label) -> FilterChip(historyProvider == id, { historyProvider = id; historyId = "" }, { Text(label) }, enabled = !working) } }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) { history.forEach { item -> FilterChip(historyId == item.str("id"), { historyId = item.str("id").orEmpty() }, { Text(item.str("title") ?: stringResource(R.string.sheet_desktop_thread)) }, enabled = !working) } }
                if (!working && history.isEmpty()) Text(stringResource(R.string.sheet_no_importable_threads_in_this_project, historyProviders.firstOrNull { it.first == historyProvider }?.second ?: "desktop"))
                Row(Modifier.fillMaxWidth().heightIn(min = PALLayout.target)
                    .toggleable(stopped, enabled = !working, role = Role.Checkbox) { stopped = it }, verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(stopped, null, enabled = !working)
                    Text(stringResource(R.string.sheet_i_stopped_the_external_cli_writer_pal_may), Modifier.weight(1f))
                }
            }
        }
        if (working) LinearProgressIndicator(Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite })
        error?.let { AncillaryFeedback(it, error = true) }
    }
}

/** record=null previews clearing the selected project. Editing always uses a reviewed revision. */
@Composable
fun MemoryRecordSheet(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String, record: JsonObject?, onDismiss: () -> Unit, onChanged: () -> Unit, kind: String = "saved", rows: List<JsonObject> = emptyList()) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val session = state.sessions.find { it.id == sessionId }; val project = state.projects.find { it.id == session?.projectId }
    val scope = rememberCoroutineScope(); val id = record?.str("id")
    var text by rememberSaveable(id) { mutableStateOf(record?.str("text").orEmpty()) }
    var preview by remember { mutableStateOf<JsonObject?>(null) }; var confirmation by rememberSaveable(id) { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }; var busy by remember { mutableStateOf(false) }; var graphBusy by remember { mutableStateOf(false) }
    val revision = record?.str("revision")
    val editable = record?.str("kind") == "saved" || record?.str("type") == "saved"
    val working = busy || graphBusy
    AncillarySheetScaffold(
        title = if (record == null) stringResource(R.string.sheet_clear_project_memory) else stringResource(R.string.mobile_memory_record),
        subtitle = project?.name ?: stringResource(R.string.sheet_selected_project),
        busy = working,
        onDismiss = onDismiss,
        action = if (editable && id != null && text.isNotBlank() && revision != null && state.supports("memory.save")) ({
            Button({
                busy = true; error = null
                signedReview(activity, repository, "memory.save", buildJsonObject { put("sessionId", sessionId); put("id", id); put("text", text); put("expectedRevision", revision) }, strings.getString(R.string.sheet_save_this_edited_fact), { busy = false; onChanged(); onDismiss() }, { error = it; busy = false })
            }, enabled = !working && preview == null, modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target)) { Text(stringResource(R.string.mobile_review_save)) }
        }) else null,
    ) {
        AncillarySection(stringResource(R.string.sheet_project), stringResource(R.string.sheet_memory_changes_stay_within_this_approved_project)) {
            SelectionContainer { Text(project?.path ?: session?.project ?: stringResource(R.string.desktop_path_unavailable), style = MaterialTheme.typography.bodySmall) }
            Text(stringResource(R.string.mobile_ollama, session?.ollamaHost?.ifBlank { state.settings.str("ollamaHost") ?: strings.getString(R.string.mobile_host_unavailable) } ?: strings.getString(R.string.mobile_host_unavailable)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (record != null) AncillarySection(stringResource(R.string.sheet_record)) {
            if (text.isNotBlank()) OutlinedTextField(text, { if (editable) text = it.take(MEMORY_FACT_LIMIT) }, readOnly = !editable, enabled = !working, minLines = 4, maxLines = 10, label = { Text(if (editable) stringResource(R.string.sheet_saved_fact) else stringResource(R.string.sheet_memory_content)) },
                supportingText = { if (editable) Text(stringResource(R.string.mobile_characters, text.length, MEMORY_FACT_LIMIT)) }, modifier = Modifier.fillMaxWidth())
            else Text(stringResource(R.string.sheet_this_graph_record_can_be_inspected_on_the))
            MemoryGraphActions(repository, state, activity, sessionId, kind, record, rows, onChanged) { graphBusy = it }
        }
        AncillarySection(
            if (record == null) stringResource(R.string.sheet_clear_memory) else stringResource(R.string.sheet_forget_record),
            stringResource(R.string.sheet_preview_the_impact_before_confirming_this_destructive_change),
        ) {
            if (preview == null) OutlinedButton(
                onClick = { scope.launch { busy = true; error = null; runCatching { repository.read("memory.forgetPreview", buildJsonObject { put("sessionId", sessionId); id?.let { put("id", it) } }).jsonObject }.onSuccess { preview = it }.onFailure { error = it.message }; busy = false } },
                enabled = !working && state.supports("memory.forgetPreview"),
                modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target),
            ) { Text(stringResource(R.string.sheet_preview_what_will_be_forgotten)) }
            preview?.let { value ->
                AncillaryFeedback(stringResource(R.string.sheet_records_will_be_suppressed_including_dependent_evidence_source, value.str("count") ?: "0"))
                OutlinedTextField(confirmation, { confirmation = it }, label = { Text(stringResource(R.string.sheet_type_to_confirm, project?.name ?: "FORGET")) }, singleLine = true, enabled = !working, modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    busy = true; error = null
                    val method = if (record == null) "memory.clear" else "memory.forget"
                    val params = buildJsonObject { put("sessionId", sessionId); if (record == null) put("confirmProjectId", project?.id) else put("id", id); put("selection", value["selection"] ?: JsonNull); put("expectedRevision", value["revision"] ?: JsonNull) }
                    signedReview(activity, repository, method, params, strings.getString(R.string.sheet_forget_reviewed_memory), { result -> busy = false; scope.launch { runCatching { repository.recordErasure(result, sessionId, if (record == null) strings.getString(R.string.sheet_cleared_memory, project?.name ?: "project") else (text.ifBlank { strings.getString(R.string.sheet_a_memory_record) }).take(80)) } }; onChanged(); onDismiss() }, { error = it; busy = false })
                }, enabled = !working && project != null && confirmation == project.name && state.supports(if (record == null) "memory.clear" else "memory.forget"),
                    modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target),
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error)) { Text(if (record == null) stringResource(R.string.sheet_clear_this_project) else stringResource(R.string.sheet_forget_this_record)) }
            }
        }
        if (working) LinearProgressIndicator(Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite })
        error?.let { AncillaryFeedback(it, error = true) }
    }
}

/**
 * W09: the graph workflows a person can do from the phone, each typed, bound to the revision on screen
 * and witnessed by their own statement: an assertion's history and correction, choosing the right
 * assertion in a conflict, an identity decision between two entities, and freezing an episode.
 */
@Composable
internal fun MemoryGraphActions(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String, kind: String, record: JsonObject, rows: List<JsonObject>, onChanged: () -> Unit, onBusyChange: (Boolean) -> Unit = {}) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope(); val id = record.str("id") ?: return
    val revision = record.str("revision")
    var history by remember(id) { mutableStateOf<JsonObject?>(null) }; var busy by remember(id) { mutableStateOf(false) }
    var error by remember(id) { mutableStateOf<String?>(null) }; var done by remember(id) { mutableStateOf<String?>(null) }
    var statement by rememberSaveable(id) { mutableStateOf("") }; var replacement by rememberSaveable(id) { mutableStateOf("") }
    var other by rememberSaveable(id) { mutableStateOf<String?>(null) }; var decision by rememberSaveable(id) { mutableStateOf("not_same") }
    fun setBusy(value: Boolean) { busy = value; onBusyChange(value) }
    fun review(method: String, params: JsonObject, title: String) { setBusy(true); error = null; done = null
        signedReview(activity, repository, method, params, title, { setBusy(false); done = strings.getString(R.string.sheet_saved_on_the_desktop); onChanged() }, { error = it; setBusy(false) }) }
    Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        if (kind == "assertions" && state.supports("memory.timeline")) {
            OutlinedButton({ scope.launch { setBusy(true); error = null; runCatching { repository.read("memory.timeline", buildJsonObject { put("sessionId", sessionId); put("id", id) }).jsonObject }.onSuccess { history = it }.onFailure { error = it.message }; setBusy(false) } }, enabled = !busy) { Text(stringResource(R.string.sheet_show_history_and_evidence)) }
            history?.let { StructuredObject(it) }
        }
        if (state.supports("memory.inspect")) {
            var detail by remember(id) { mutableStateOf<JsonObject?>(null) }
            OutlinedButton({ scope.launch { setBusy(true); error = null; runCatching { repository.read("memory.inspect", buildJsonObject { put("sessionId", sessionId); put("id", id) }).jsonObject }.onSuccess { detail = it }.onFailure { error = it.message }; setBusy(false) } },
                enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target)) { Text(stringResource(R.string.memory_show_evidence)) }
            detail?.let { StructuredObject(it) }
        }
        val statementField: @Composable (String) -> Unit = { label -> OutlinedTextField(statement, { statement = it.take(2000) }, label = { Text(label) }, minLines = 2, modifier = Modifier.fillMaxWidth(), supportingText = { Text(stringResource(R.string.sheet_your_own_words_are_kept_as_the_evidence)) }) }
        if (kind == "assertions" && revision != null && state.supports("memory.correct")) {
            Text(stringResource(R.string.sheet_correct_this), fontWeight = FontWeight.Medium)
            OutlinedTextField(replacement, { replacement = it.take(200) }, label = { Text(stringResource(R.string.sheet_what_it_should_be)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
            statementField(strings.getString(R.string.sheet_your_correction_as_you_would_say_it))
            Button({ review("memory.correct", buildJsonObject { put("sessionId", sessionId); put("id", id); put("expectedRevision", revision); put("statement", statement.trim()); put("change", buildJsonObject { put("objectName", replacement.trim()) }) }, strings.getString(R.string.sheet_correct_this_memory)) },
                enabled = !busy && replacement.isNotBlank() && statement.isNotBlank()) { Text(stringResource(R.string.sheet_review_correct)) }
            if (record.str("status") in setOf("conflict", "contested", "disputed") && state.supports("memory.resolveConflict"))
                OutlinedButton({ review("memory.resolveConflict", buildJsonObject { put("sessionId", sessionId); put("id", id); put("expectedRevision", revision); put("statement", statement.trim()) }, strings.getString(R.string.sheet_keep_this_one_in_the_conflict)) }, enabled = !busy && statement.isNotBlank()) { Text(stringResource(R.string.sheet_this_one_is_right)) }
        }
        if (kind == "entities" && state.supports("memory.identity")) {
            val type = record.str("type")
            val candidates = rows.filter { it.str("id") != id && it.str("type") == type }
            if (candidates.isNotEmpty()) {
                Text(stringResource(R.string.sheet_compare_with_another_on_this_page, type ?: "entity"), fontWeight = FontWeight.Medium)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) { candidates.forEach { row -> val rowId = row.str("id"); FilterChip(other == rowId, { other = rowId }, { Text(row.str("text") ?: stringResource(R.string.sheet_entity)) }) } }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) { listOf("same" to strings.getString(R.string.sheet_the_same), "not_same" to strings.getString(R.string.sheet_not_the_same), "possible" to strings.getString(R.string.sheet_possibly_the_same)).forEach { (value, label) -> FilterChip(decision == value, { decision = value }, { Text(label) }) } }
                statementField(strings.getString(R.string.sheet_why_in_your_words))
                Button({ review("memory.identity", buildJsonObject { put("sessionId", sessionId); put("leftId", id); put("rightId", other); put("decision", decision); put("statement", statement.trim()) }, strings.getString(R.string.sheet_record_this_identity_decision)) },
                    enabled = !busy && other != null && statement.isNotBlank()) { Text(stringResource(R.string.sheet_review_record)) }
            }
        }
        if (kind == "entities" && state.supports("memory.identities")) IdentityDecisions(repository, state, activity, sessionId, id, done)
        if (kind == "episodes" && state.supports("memory.freezeEpisode"))
            OutlinedButton({ review("memory.freezeEpisode", buildJsonObject { put("sessionId", sessionId); put("id", id) }, strings.getString(R.string.sheet_freeze_this_episode)) }, enabled = !busy) { Text(stringResource(R.string.sheet_freeze_this_episode)) }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        done?.let { Text(it, color = MaterialTheme.colorScheme.primary) }; error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

/** Saved facts are limited to 2,000 characters on the desktop; adding and editing use the same limit. */
internal const val MEMORY_FACT_LIMIT = 2000

@Composable
fun MobileMaintenanceSection() {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val context = LocalContext.current; val scope = rememberCoroutineScope(); val power = context.getSystemService(PowerManager::class.java)
    val development = remember { dev.otectus.pmc.mobile.data.ReleaseChannel.forPackage(context.packageName).development }
    var unrestricted by remember { mutableStateOf(power.isIgnoringBatteryOptimizations(context.packageName)) }
    var busy by remember { mutableStateOf(false) }; var status by remember { mutableStateOf<String?>(null) }; var release by remember { mutableStateOf<String?>(null) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) unrestricted = power.isIgnoringBatteryOptimizations(context.packageName) }
        lifecycle.addObserver(observer); onDispose { lifecycle.removeObserver(observer) }
    }
    suspend fun check() {
        busy = true; release = null
        runCatching { checkMobileRelease(context) }.onSuccess { release = it; status = if (it == null) strings.getString(if (development) R.string.snapshot_update_current else R.string.stable_update_current) else strings.getString(if (development) R.string.snapshot_update_available else R.string.stable_update_available) }.onFailure { status = strings.getString(R.string.sheet_update_check_unavailable_chat_is_unaffected) }
        busy = false
    }
    LaunchedEffect(Unit) {
        val last = withContext(Dispatchers.IO) { context.getSharedPreferences("public-release-cache", android.content.Context.MODE_PRIVATE).getLong("lastCheck", 0) }
        if (System.currentTimeMillis() - last > TimeUnit.DAYS.toMillis(1)) check()
    }
    Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        Text(stringResource(R.string.sheet_battery_updates), style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
        Text(if (unrestricted) stringResource(R.string.sheet_battery_optimization_exemption_is_enabled_delivery_still_needs) else stringResource(R.string.sheet_battery_optimization_can_delay_approval_notifications_while_the), color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedButton({ if (!context.open(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))) status = strings.getString(R.string.open_refused); unrestricted = power.isIgnoringBatteryOptimizations(context.packageName) },
            modifier = Modifier.heightIn(min = PALLayout.target)) { Text(stringResource(R.string.sheet_open_battery_settings)) }
        if (development) Text(stringResource(R.string.sheet_this_is_a_development_build_it_updates_from, context.packageName),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedButton({ scope.launch { check() } }, enabled = !busy, modifier = Modifier.heightIn(min = PALLayout.target)) { Text(if (busy) stringResource(R.string.sheet_checking) else stringResource(R.string.sheet_check_for_updates)) }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite })
        status?.let { AncillaryFeedback(it) }
        release?.let { url -> Button({ if (!context.open(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)))) status = strings.getString(R.string.open_refused) },
            modifier = Modifier.heightIn(min = PALLayout.target)) { Text(stringResource(R.string.sheet_open_github_release)) } }
    }
}

/**
 * The update check itself is [dev.otectus.pmc.mobile.data.ReleaseCheck]: this supplies its HTTP
 * requests (bounded bodies and timeouts, no token) and keeps its ETag cache in preferences.
 */
private suspend fun checkMobileRelease(context: android.content.Context): String? = withContext(Dispatchers.IO) {
    val preferences = context.getSharedPreferences("public-release-cache", android.content.Context.MODE_PRIVATE)
    preferences.edit().putLong("lastCheck", System.currentTimeMillis()).apply()
    val client = OkHttpClient.Builder().connectTimeout(5, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).callTimeout(15, TimeUnit.SECONDS).build()
    val ownCode = context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode
    val cache = object : dev.otectus.pmc.mobile.data.ReleaseCache {
        override fun body(page: Int) = preferences.getString("body-$page", null)
        override fun etag(page: Int) = preferences.getString("etag-$page", null)
        override fun store(page: Int, body: String, etag: String?) { preferences.edit().putString("body-$page", body).putString("etag-$page", etag).apply() }
    }
    dev.otectus.pmc.mobile.data.ReleaseCheck(dev.otectus.pmc.mobile.data.ReleaseChannel.forPackage(context.packageName), ownCode, android.os.Build.VERSION.SDK_INT, { url, etag ->
        val builder = Request.Builder().url(url).header("Accept", if (url.startsWith("https://api.github.com/")) "application/vnd.github+json" else "application/json")
        etag?.let { builder.header("If-None-Match", it) }
        client.newCall(builder.build()).execute().use { response ->
            // Release pages are bounded at 2 MiB, metadata at 8 KiB.
            val limit = if (url.startsWith("https://api.github.com/")) 2 * 1024 * 1024 else 8192
            dev.otectus.pmc.mobile.data.HttpReply(response.code, if (response.isSuccessful) response.body?.byteStream()?.use { it.readBounded(limit) }?.toString(Charsets.UTF_8) else null, response.header("ETag"))
        }
    }, cache).newest()
}

private fun InputStream.readBounded(limit: Int): ByteArray {
    val result = ByteArrayOutputStream(); val buffer = ByteArray(8192)
    while (true) { val count = read(buffer); if (count < 0) break; check(result.size() + count <= limit) { "Update response exceeds limit" }; result.write(buffer, 0, count) }
    return result.toByteArray()
}

/** What was decided about this remembered thing and others, with each decision's own words and its undo. */
@Composable
internal fun IdentityDecisions(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String, entityId: String, changed: String?) {
    val strings = androidx.compose.ui.platform.LocalResources.current
    var decisions by remember(entityId) { mutableStateOf<List<JsonObject>>(emptyList()) }
    var error by remember(entityId) { mutableStateOf<String?>(null) }
    var attempt by remember(entityId) { mutableIntStateOf(0) }
    LaunchedEffect(entityId, changed, attempt) {
        ownerCall { repository.read("memory.identities", buildJsonObject { put("sessionId", sessionId) }) as JsonObject }
            .onSuccess { value -> decisions = value.list("decisions").filter { it.obj("left")?.str("id") == entityId || it.obj("right")?.str("id") == entityId }; error = null }.onFailure { error = it.message }
    }
    IdentityRows(decisions, entityId, state.supports("memory.identityUndo")) { row ->
        signedReview(activity, repository, "memory.identityUndo", buildJsonObject { put("sessionId", sessionId); put("id", row.str("id").orEmpty()); put("expectedRevision", row.num("revision")?.toString().orEmpty()) }, strings.getString(R.string.memory_identity_undo), { attempt++ }, { error = it })
    }
    error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
}
@Composable
internal fun IdentityRows(decisions: List<JsonObject>, entityId: String, canUndo: Boolean, undo: (JsonObject) -> Unit) {
    if (decisions.isEmpty()) return
    Text(stringResource(R.string.memory_identity_decisions), fontWeight = FontWeight.Medium)
    decisions.forEach { row ->
        val other = (if (row.obj("left")?.str("id") == entityId) row.obj("right") else row.obj("left"))?.str("name").orEmpty()
        val label = stringResource(when (row.str("decision")) { "same" -> R.string.memory_identity_same; "not_same" -> R.string.memory_identity_different; else -> R.string.memory_identity_possible }, other)
        Row(Modifier.fillMaxWidth().heightIn(min = PALLayout.target), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(if (row.isTrue("reverted")) stringResource(R.string.memory_identity_undone, label) else label)
                row.str("witness")?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            }
            if (canUndo && !row.isTrue("reverted")) TextButton({ undo(row) }) { Text(stringResource(R.string.memory_identity_undo)) }
        }
    }
}
