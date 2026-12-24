@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class, androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package dev.otectus.pmc.mobile

import androidx.compose.ui.res.stringResource
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.otectus.pmc.mobile.data.PALRepository
import dev.otectus.pmc.mobile.data.ConnectionState
import dev.otectus.pmc.mobile.data.MobileState
import dev.otectus.pmc.mobile.data.traits
import dev.otectus.pmc.mobile.data.providerConnections
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

/**
 * The Workbench on the phone (PAL Everywhere §8): the same Files, reviewed Changes, Library and Runs the desktop's
 * Workbench shows for a conversation, plus Terminal. Everything runs on the desktop: the phone shows desktop paths,
 * sends edits through the same change engine and moves bytes as verified transfers. A phone with limited access,
 * or a desktop without these features, gets a literal explanation instead of controls.
 */
private enum class WorkTab(val label: Int) {
    Files(R.string.work_tab_files),
    Changes(R.string.work_tab_changes),
    Library(R.string.work_tab_library),
    Runs(R.string.work_tab_runs),
    Shelf(R.string.tools_tab_shelf),
    Terminal(R.string.work_tab_terminal),
    Desktop(R.string.work_tab_desktop),
}

@Composable
internal fun WorkScreen(
    repository: PALRepository,
    state: MobileState,
    activity: FragmentActivity,
    preferredSessionId: String?,
    initialTab: String? = null,
    consumedInitialTab: () -> Unit = {},
    openConversation: (String) -> Unit,
    openOwnerSection: (String, String?) -> Unit,
) {
    // Keep navigation and each pane's saveable state mounted while a signed action briefly re-authenticates.
    // Otherwise starting a terminal can recreate Work at the default Files tab before the action result arrives.
    var tab by rememberSaveable { mutableStateOf(WorkTab.Files.name) }
    val tabStates = rememberSaveableStateHolder()
    val terminalRetention = remember { TerminalRetention() }
    LaunchedEffect(initialTab) {
        if (initialTab != null && WorkTab.entries.any { it.name == initialTab }) {
            tab = initialTab
            consumedInitialTab()
        }
    }
    val current = WorkTab.entries.find { it.name == tab } ?: WorkTab.Files
    val conversations = state.sessions.filter { !it.archived }
    var sessionId by rememberSaveable { mutableStateOf(preferredSessionId ?: conversations.firstOrNull()?.id.orEmpty()) }
    var pendingLabArtifact by rememberSaveable { mutableStateOf("") }
    var pendingLabVersion by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(preferredSessionId) { if (preferredSessionId != null) sessionId = preferredSessionId }
    val online = state.connection is ConnectionState.Online
    if (!online) return RecoveryPage(state, repository::retry)
    // Limited phones with Desktop control can still use Work → Desktop directly.
    if (!state.owner) {
        if (state.supports("desktop.status") || state.supports("desktop.apps")) {
            return DesktopScreen(repository, state, activity)
        }
        val role = (state.connection as? ConnectionState.Online)?.role
        return if (role == "observer") WorkNotice(stringResource(R.string.work_observer_read_only), stringResource(R.string.work_this_phone_can_read_its_allowed_conversations_and))
        else WorkNotice(stringResource(R.string.computer_limited_access), stringResource(R.string.work_this_phone_can_use_only_the_projects_and))
    }
    if (!state.has("owner.policy.v1")) return WorkNotice(stringResource(R.string.work_update_pal_on_your_desktop), stringResource(R.string.work_this_desktop_does_not_offer_the_workbench_to))
    val session = state.sessions.firstOrNull { it.id == sessionId }
    Column(Modifier.fillMaxSize()) {
        PrimaryScrollableTabRow(selectedTabIndex = current.ordinal, edgePadding = PALLayout.small) {
            WorkTab.entries.forEach { item -> Tab(current == item, { tab = item.name }, text = { Text(stringResource(item.label)) }) }
        }
        if (current != WorkTab.Terminal && current != WorkTab.Desktop) Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { ConversationPicker(state, sessionId) { sessionId = it } }
            if (session != null) ConversationActions(repository, activity, session,
                openSetup = { openOwnerSection("Working setups", session.id) }, select = { sessionId = it })
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                current == WorkTab.Desktop -> tabStates.SaveableStateProvider("desktop") { DesktopScreen(repository, state, activity) }
                current == WorkTab.Terminal -> tabStates.SaveableStateProvider("terminal:${session?.project.orEmpty()}") { TerminalScreen(repository, state, activity, session?.project, terminalRetention) }
                session == null -> WorkNotice(stringResource(R.string.computer_choose_a_conversation), stringResource(R.string.work_files_changes_the_library_and_runs_belong_to))
                else -> tabStates.SaveableStateProvider("$sessionId:${current.name}") {
                    when (current) {
                        WorkTab.Files -> FilesTab(repository, state, activity, sessionId)
                        WorkTab.Changes -> ChangesTab(repository, state, activity, sessionId)
                        WorkTab.Library -> LibraryTab(repository, state, activity, sessionId) { artifact, version -> pendingLabArtifact=artifact; pendingLabVersion=version; tab=WorkTab.Runs.name }
                        WorkTab.Runs -> RunsTab(repository, state, activity, sessionId, pendingLabArtifact, pendingLabVersion, consumedPending = { pendingLabArtifact=""; pendingLabVersion="" }, openSettings = { openOwnerSection("Desktop settings", sessionId) })
                        WorkTab.Shelf -> ShelfTab(repository, state, sessionId, openConversation)
                        WorkTab.Terminal, WorkTab.Desktop -> Unit
                    }
                }
            }
        }
    }
}

@Composable
internal fun WorkNotice(title: String, detail: String) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(PALLayout.sectionGap),
        verticalArrangement = Arrangement.spacedBy(PALLayout.small, Alignment.CenterVertically)) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
        Text(detail, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun ConversationPicker(state: MobileState, sessionId: String, select: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val session = state.sessions.firstOrNull { it.id == sessionId }
    Box(Modifier.fillMaxWidth().padding(horizontal = PALLayout.groupGap, vertical = PALLayout.small)) {
        OutlinedButton({ open = true }, Modifier.fillMaxWidth()) {
            Text(session?.let { "${it.title} · ${it.project.orEmpty().substringAfterLast('/')}" } ?: stringResource(R.string.computer_choose_a_conversation), Modifier.weight(1f), maxLines = 1)
            Icon(Icons.Default.ArrowDropDown, null)
        }
        DropdownMenu(open, { open = false }) {
            state.sessions.filter { !it.archived }.take(60).forEach { item ->
                DropdownMenuItem(text = { Text("${item.title} · ${item.project.orEmpty().substringAfterLast('/')}", maxLines = 1) }, onClick = { open = false; select(item.id) })
            }
        }
    }
}

/** What the conversation's model may use: the same switches as the desktop Workbench, changed with a signed action. */
@Composable
private fun ModelFamilies(repository: PALRepository, activity: FragmentActivity, session: dev.otectus.pmc.mobile.protocol.Session) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    var families by remember(session.id) { mutableStateOf<Set<String>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var expanded by rememberSaveable(session.id) { mutableStateOf(true) }
    var confirmHost by remember { mutableStateOf(false) }
    var hostAutomatic by remember { mutableStateOf<Boolean?>(null) }
    var hostRuleLoading by remember { mutableStateOf(false) }
    var configRevision by remember(session.id) { mutableStateOf(session.configRevision) }
    var loadAttempt by remember(session.id) { mutableIntStateOf(0) }
    LaunchedEffect(session.id, session.configRevision, loadAttempt) {
        error = null
        runCatching { repository.request("sessions.get", buildJsonObject { put("sessionId", session.id) }) as JsonObject }
            .onSuccess { dto ->
                families = dto.strings("capabilities").toSet()
                configRevision = dto.str("configRevision") ?: session.configRevision
                error = null
            }
            .onFailure { if (it is kotlinx.coroutines.CancellationException) throw it else error = it.message ?: strings.getString(R.string.model_access_failed) }
    }
    val current = families
    if (current == null) {
        if (error == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        else {
            AncillaryFeedback(error.orEmpty(), error = true)
            TextButton({ loadAttempt++ }) { Text(stringResource(R.string.action_retry)) }
        }
        return
    }
    fun update(family: String, label: String) = scope.launch {
        val next = if (family in current) current - family else current + family
        runCatching { signed(activity, repository, "owner.sessions.capabilities", buildJsonObject {
            put("sessionId", session.id); put("expectedConfigRevision", configRevision)
            put("capabilities", buildJsonObject { listOf("files", "images", "analysis", "host").forEach { put(it, it in next) } })
        }, if (family in current) strings.getString(R.string.work_stop_offering, label) else strings.getString(R.string.work_offer_to_the_model, label)) }.onSuccess { result ->
            families = next
            (result as? JsonObject)?.str("configRevision")?.let { configRevision = it }
            error = null
        }.onFailure { error = it.message }
    }
    fun reviewHost() {
        confirmHost = true
        hostAutomatic = null
        hostRuleLoading = true
        scope.launch {
            runCatching { repository.request("owner.permissions.get", buildJsonObject { put("sessionId", session.id) }) as JsonObject }
                .onSuccess { hostAutomatic = it.list("effective").firstOrNull()?.isTrue("cli") }
                .onFailure { error = it.message }
            hostRuleLoading = false
        }
    }
    Column(Modifier.padding(horizontal = PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
        OutlinedButton({ expanded = !expanded }, Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.work_model_access_on, current.size), Modifier.weight(1f))
            Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown, null)
        }
        if (expanded) FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.Center) {
        listOf("files" to stringResource(R.string.work_option_files), "images" to stringResource(R.string.work_option_images), "analysis" to stringResource(R.string.work_option_analysis), "host" to strings.getString(R.string.work_host_commands)).forEach { (family, label) ->
                FilterChip(family in current, { if (family == "host" && family !in current) reviewHost() else update(family, label) }, { Text(label) })
            }
        }
        if ("host" in current) Text(stringResource(R.string.work_host_commands_run_as_your_desktop_account_with), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
    }
    if (confirmHost) AlertDialog(
        onDismissRequest = { confirmHost = false },
        title = { Text(stringResource(R.string.work_run_commands_as_your_desktop_account)) },
        text = { Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            Text(stringResource(R.string.work_this_lets_the_model_in_run_commands_with, session.title))
            Text(when { hostRuleLoading -> stringResource(R.string.work_checking_this_conversations_approval_rule); hostAutomatic == true -> stringResource(R.string.work_current_rule_commands_may_run_automatically_under_this); hostAutomatic == false -> stringResource(R.string.work_current_rule_each_command_asks_before_it_runs); else -> stringResource(R.string.work_the_current_approval_rule_could_not_be_read) }, fontWeight = FontWeight.SemiBold)
        } },
        confirmButton = { Button({ confirmHost = false; update("host", strings.getString(R.string.work_host_commands)) }, enabled = !hostRuleLoading) { Text(stringResource(R.string.work_turn_on_host_commands)) } },
        dismissButton = { TextButton({ confirmHost = false }) { Text(stringResource(R.string.action_cancel)) } },
    )
}

/** Export (share as Markdown), branch and delete: the desktop's conversation actions, for this conversation. */
@Composable
private fun ConversationActions(repository: PALRepository, activity: FragmentActivity, session: dev.otectus.pmc.mobile.protocol.Session, openSetup: () -> Unit, select: (String) -> Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val live by repository.state.collectAsStateWithLifecycle()
    var open by remember { mutableStateOf(false) }
    var modelAccess by rememberSaveable(session.id) { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    if (modelAccess) AncillarySheetScaffold(stringResource(R.string.work_model_access), session.title, busy = false, onDismiss = { modelAccess = false }) {
        ModelFamilies(repository, activity, session)
    }
    var error by remember { mutableStateOf<String?>(null) }
    Box {
        IconButton({ open = true }) { Icon(Icons.Default.MoreVert, stringResource(R.string.conversation_actions)) }
        DropdownMenu(open, { open = false }) {
            DropdownMenuItem(text = { Text(stringResource(R.string.work_apply_working_setup)) }, onClick = { open = false; openSetup() })
            // PAL runs these conversations itself, whichever provider answers; what the desktop says about a provider decides.
            if (live.traits(session.provider).kind != "cli")
                DropdownMenuItem(text = { Text(stringResource(R.string.work_model_access)) }, onClick = { open = false; modelAccess = true })
            DropdownMenuItem(text = { Text(stringResource(R.string.work_share_as_markdown)) }, onClick = { open = false; scope.launch {
                ownerCall {
                    val exported = repository.request("owner.sessions.export", buildJsonObject { put("sessionId", session.id) }) as JsonObject
                    val intent = withContext(Dispatchers.IO) { conversationShare(context, exported.str("text").orEmpty(), exported.str("filename") ?: session.title) }
                    if (!context.open(Intent.createChooser(intent, strings.getString(R.string.work_share_conversation)))) error(strings.getString(R.string.open_refused))
                }.onSuccess { error = null }.onFailure { error = it.message }
            } })
            DropdownMenuItem(text = { Text(stringResource(R.string.work_branch_with_its_last_messages)) }, onClick = { open = false; scope.launch {
                runCatching {
                    val preview = repository.request("sessions.handoffPreview", buildJsonObject { put("sessionId", session.id) }) as JsonObject
                    signed(activity, repository, "owner.sessions.branch", buildJsonObject { put("sessionId", session.id); put("text", preview.str("draft").orEmpty().ifBlank { strings.getString(R.string.work_continue_from, session.title) }) }, strings.getString(R.string.work_branch, session.title)) as JsonObject
                }.onSuccess { branch -> branch.str("id")?.let(select) }.onFailure { error = it.message }
            } })
            DropdownMenuItem(text = { Text(stringResource(R.string.work_delete_conversation)) }, onClick = { open = false; confirmDelete = true })
        }
    }
    error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    if (confirmDelete) AlertDialog({ confirmDelete = false }, title = { Text(stringResource(R.string.computer_delete_2, session.title)) }, text = { Text(stringResource(R.string.work_the_conversation_its_files_in_pal_and_its)) },
        confirmButton = { Button({ confirmDelete = false; scope.launch { runCatching { signed(activity, repository, "owner.sessions.delete", buildJsonObject { put("sessionId", session.id); put("expectedRevision", session.revision) }, strings.getString(R.string.work_delete, session.title)) }.onFailure { error = it.message } } }) { Text(stringResource(R.string.action_delete)) } },
        dismissButton = { TextButton({ confirmDelete = false }) { Text(stringResource(R.string.work_keep_it)) } })
}

@Composable
private fun Status(error: String?, info: String?) {
    error?.let { Text(it, Modifier.padding(horizontal = PALLayout.groupGap), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    info?.let { Text(it, Modifier.padding(horizontal = PALLayout.groupGap), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall) }
}

// ── Files ────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun FilesTab(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    var roots by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var grants by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var rootId by rememberSaveable { mutableStateOf("") }
    var path by rememberSaveable { mutableStateOf("") }
    var entries by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var openFile by rememberSaveable { mutableStateOf<String?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    var matches by remember { mutableStateOf<List<JsonObject>?>(null) }
    var choosing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    fun loadRoots() = scope.launch {
        runCatching { repository.read("workbench.roots", buildJsonObject { put("sessionId", sessionId) }) as JsonObject }
            .onSuccess { value -> roots = value.list("roots"); grants = value.list("grants"); if (roots.none { it.str("id") == rootId }) { rootId = roots.firstOrNull()?.str("id").orEmpty(); path = "" } }
            .onFailure { error = it.message }
    }
    fun loadDirectory() = scope.launch {
        if (rootId.isEmpty()) { entries = emptyList(); return@launch }
        loading = true; error = null
        runCatching { repository.read("workbench.files.list", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("path", path); put("limit", 300) }) as JsonObject }
            .onSuccess { entries = it.list("entries") }.onFailure { error = it.message }
        loading = false
    }
    LaunchedEffect(sessionId) { loadRoots() }
    LaunchedEffect(rootId, path) { loadDirectory() }
    val root = roots.firstOrNull { it.str("id") == rootId }
    openFile?.let { file -> return FileView(repository, activity, sessionId, rootId, root, file) { openFile = null; loadDirectory() } }
    if (choosing) return FolderChooser(repository, state.sessions.firstOrNull { it.id == sessionId }?.project, { choosing = false }) { chosen, write ->
        choosing = false
        scope.launch {
            runCatching { signed(activity, repository, "workbench.addRoot", buildJsonObject { put("sessionId", sessionId); put("path", chosen); put("policy", buildJsonObject { put("write", write) }) }, strings.getString(R.string.work_use_in_this_conversation, chosen)) }
                .onSuccess { loadRoots() }.onFailure { error = it.message }
        }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = PALLayout.sectionGap)) {
        item {
            FlowRow(Modifier.padding(horizontal = PALLayout.groupGap), horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                roots.forEach { item -> FilterChip(item.str("id") == rootId, { rootId = item.str("id").orEmpty(); path = ""; matches = null }, { Text(item.str("name") ?: stringResource(R.string.work_folder)) }) }
                AssistChip({ choosing = true }, { Text(stringResource(R.string.work_add_a_folder)) }, leadingIcon = { Icon(Icons.Default.Add, null) })
                if (state.supports("workbench.conversationRoot") && roots.none { it.str("kind") == "conversation" }) AssistChip({ scope.launch {
                    runCatching { signed(activity, repository, "workbench.conversationRoot", buildJsonObject { put("sessionId", sessionId) }, strings.getString(R.string.tools_private_action)) as JsonObject }
                        .onSuccess { made -> rootId = made.str("id").orEmpty(); path = ""; loadRoots() }.onFailure { error = it.message }
                } }, { Text(stringResource(R.string.tools_private)) })
            }
        }
        if (roots.isEmpty()) item { Text(stringResource(R.string.work_no_folders_yet_add_a_folder_from_this), Modifier.padding(PALLayout.groupGap), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        if (root != null) {
            item {
                FolderPermissions(repository, activity, sessionId, root, grants.firstOrNull { it.str("rootId") == root.str("id") }) { loadRoots() }
                Text(listOf(root.str("path").orEmpty(), path).filter { it.isNotEmpty() }.joinToString("/") + stringResource(R.string.work_on, state.desktop?.desktopName ?: strings.getString(R.string.desktop_the_desktop)) +
                    (if (root.obj("policy")?.isTrue("write") == true) stringResource(R.string.work_editable) else stringResource(R.string.work_read_only)),
                    Modifier.padding(horizontal = PALLayout.groupGap), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Row(Modifier.padding(horizontal = PALLayout.groupGap), verticalAlignment = Alignment.CenterVertically) {
                    if (path.isNotEmpty()) TextButton({ path = path.substringBeforeLast('/', "") }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, null); Text(stringResource(R.string.work_up)) }
                    OutlinedTextField(query, { query = it }, Modifier.weight(1f), singleLine = true, placeholder = { Text(stringResource(R.string.work_search_in_this_folder)) }, trailingIcon = {
                        IconButton({ scope.launch {
                            if (query.isBlank()) { matches = null; return@launch }
                            runCatching { repository.read("workbench.files.search", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("path", path); put("query", query) }) as JsonObject }
                                .onSuccess { matches = it.list("matches") }.onFailure { error = it.message }
                        } }) { Icon(Icons.Default.Search, stringResource(R.string.action_search)) }
                    })
                }
            }
        }
        item { if (loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = PALLayout.groupGap)); Status(error, null) }
        val found = matches
        if (found != null) {
            item { Text(stringResource(R.string.work_match, found.size, if (found.size == 1) "" else "es"), Modifier.padding(PALLayout.groupGap), style = MaterialTheme.typography.titleSmall) }
            items(found) { match ->
                ListItem(headlineContent = { Text(match.str("path").orEmpty(), maxLines = 1) }, supportingContent = { Text("${match.int("line") ?: ""}: ${match.str("text").orEmpty().trim()}", fontFamily = FontFamily.Monospace, maxLines = 2) },
                    modifier = Modifier.clickable { openFile = match.str("path") })
            }
        } else keyedItems(entries, { it.str("path").orEmpty() }) { entry ->
            val folder = entry.str("type") == "directory"
            ListItem(headlineContent = { Text(entry.str("name").orEmpty()) },
                supportingContent = { Text(if (folder) stringResource(R.string.work_folder) else byteSize(entry.num("size")) + if (entry.isTrue("credential")) stringResource(R.string.work_may_hold_credentials) else "") },
                leadingContent = { Icon(if (folder) Icons.AutoMirrored.Filled.List else Icons.Default.Create, null) },
                modifier = Modifier.clickable { val target = entry.str("path").orEmpty(); if (folder) path = target else openFile = target })
        }
    }
}

/** A folder's permissions (edit, run commands) and a time-limited edit permission for the model, as on the desktop. */
@Composable
private fun FolderPermissions(repository: PALRepository, activity: FragmentActivity, sessionId: String, root: JsonObject, grant: JsonObject?, reload: () -> Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    val policy = root.obj("policy"); val rootId = root.str("id").orEmpty()
    var error by remember { mutableStateOf<String?>(null) }
    var removing by remember { mutableStateOf(false) }
    if (removing) ToolDialog(stringResource(R.string.tools_root_remove_title, root.str("name").orEmpty()), { removing = false }, confirm = { Button({ removing = false; scope.launch {
        runCatching { repository.mutate("workbench.removeRoot", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId) }) }.onSuccess { error = null; reload() }.onFailure { error = it.message }
    } }) { Text(stringResource(R.string.tools_root_remove)) } }) { Text(stringResource(R.string.tools_root_remove_body)) }
    fun update(key: String, value: Boolean) = scope.launch {
        runCatching { signed(activity, repository, "workbench.updateRoot", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("expectedRevision", (root["revision"] as? JsonPrimitive)?.content ?: "0"); put("policy", buildJsonObject { put(key, value) }) }, strings.getString(R.string.work_change_s_permissions, root.str("name"))) }
            .onSuccess { error = null; reload() }.onFailure { error = it.message }
    }
    FlowRow(Modifier.padding(horizontal = PALLayout.groupGap), horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        FilterChip(policy?.isTrue("write") == true, { update("write", policy?.isTrue("write") != true) }, { Text(stringResource(R.string.work_create_and_edit)) })
        FilterChip(policy?.isTrue("execute") == true, { update("execute", policy?.isTrue("execute") != true) }, { Text(stringResource(R.string.work_run_commands)) })
        AssistChip({ removing = true }, { Text(stringResource(R.string.tools_root_remove)) })
        if (policy?.isTrue("write") == true && grant == null) AssistChip({ scope.launch {
            runCatching { signed(activity, repository, "workbench.grantEdits", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("minutes", 30) }, strings.getString(R.string.work_let_the_model_edit_for_30_minutes, root.str("name"))) }
                .onSuccess { error = null; reload() }.onFailure { error = it.message }
        } }, { Text(stringResource(R.string.work_allow_model_edits_30_min)) })
    }
    if (grant != null) {
        val expiry = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(grant.num("expires") ?: 0))
        Row(Modifier.fillMaxWidth().padding(horizontal = PALLayout.groupGap), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.work_model_can_edit_until, expiry), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.tertiary)
            TextButton({ scope.launch {
                runCatching { repository.mutate("workbench.revokeGrant", buildJsonObject { put("sessionId", sessionId); put("id", grant.str("id").orEmpty()) }) }
                    .onSuccess { error = null; reload() }.onFailure { error = it.message }
            } }) { Text(stringResource(R.string.work_end_now)) }
        }
    }
    error?.let { Text(it, Modifier.padding(horizontal = PALLayout.groupGap), style = MaterialTheme.typography.bodySmall) }
}

/** A desktop folder picker for the owner: names only, never contents; choosing is the owner's act. */
@Composable
private fun FolderChooser(repository: PALRepository, start: String?, dismiss: () -> Unit, choose: (String, Boolean) -> Unit) {
    val scope = rememberCoroutineScope()
    var listing by remember { mutableStateOf<JsonObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var write by remember { mutableStateOf(true) }
    fun go(target: String?) = scope.launch {
        runCatching { repository.read("workbench.browse", buildJsonObject { target?.let { put("path", it) } }) as JsonObject }.onSuccess { listing = it; error = null }.onFailure { error = it.message }
    }
    LaunchedEffect(Unit) { go(start) }
    Column(Modifier.fillMaxSize().padding(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(dismiss) { Icon(Icons.Default.Close, stringResource(R.string.action_cancel)) }
            Text(stringResource(R.string.work_choose_a_folder_on_the_desktop), style = MaterialTheme.typography.titleMedium)
        }
        val current = listing
        Text(current?.str("path") ?: stringResource(R.string.transcript_loading_full_message), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
        Status(error, null)
        Row(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalAlignment = Alignment.CenterVertically) {
            current?.str("parent")?.let { parent -> OutlinedButton({ go(parent) }) { Text(stringResource(R.string.work_up)) } }
            OutlinedButton({ go(current?.str("home")) }) { Text(stringResource(R.string.work_home)) }
            Checkbox(write, { write = it }); Text(stringResource(R.string.work_allow_edits))
        }
        Button({ current?.str("path")?.let { choose(it, write) } }, enabled = current != null) { Text(stringResource(R.string.work_use_this_folder)) }
        LazyColumn(Modifier.weight(1f)) {
            keyedItems(current?.list("items").orEmpty().filter { it.str("kind") == "folder" }, { it.str("path").orEmpty() }) { item ->
                ListItem(headlineContent = { Text(item.str("name").orEmpty()) }, leadingContent = { Icon(Icons.AutoMirrored.Filled.List, null) }, modifier = Modifier.clickable { go(item.str("path")) })
            }
        }
    }
}

/** A file from the desktop: line numbers, search, and an editor that saves through the change engine. */
/** An edit in progress and the version of the file it started from, kept together when the phone is turned. */
internal data class FileEdit(val version: String, val text: String)
internal val fileEditSaver = androidx.compose.runtime.saveable.listSaver<FileEdit?, String>({ edit -> if (edit == null) emptyList() else listOf(edit.version, edit.text) }, { if (it.size == 2) FileEdit(it[0], it[1]) else null })

@Composable
private fun FileView(repository: PALRepository, activity: FragmentActivity, sessionId: String, rootId: String, root: JsonObject?, file: String, close: () -> Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    var text by remember { mutableStateOf<JsonObject?>(null) }
    var edit by rememberSaveable(file, stateSaver = fileEditSaver) { mutableStateOf<FileEdit?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var info by remember { mutableStateOf<String?>(null) }
    var find by rememberSaveable { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var translating by remember { mutableStateOf(false) }
    var table by remember { mutableStateOf<JsonObject?>(null) }
    var language by rememberSaveable { mutableStateOf("") }
    var glossary by rememberSaveable { mutableStateOf("") }
    fun load() = scope.launch {
        error = null
        // The whole text when it fits one change (256 KiB); otherwise the first 300 lines, read only.
        runCatching { repository.read("workbench.files.text", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("path", file) }) as JsonObject }
            .recoverCatching { repository.read("workbench.files.read", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("path", file); put("lineCount", 300) }) as JsonObject }
            .onSuccess { text = it }.onFailure { error = it.message }
    }
    LaunchedEffect(file) { load() }
    val current = edit
    val start = text?.let { shown -> shown.str("version")?.let { version -> shown.str("text")?.let { FileEdit(version, it) } } }
    val editable = root?.obj("policy")?.isTrue("write") == true && start != null && text?.isTrue("truncated") != true && text?.num("totalLines") == null
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.padding(horizontal = PALLayout.tight), verticalAlignment = Alignment.CenterVertically) {
            IconButton(close) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.work_back_to_the_folder)) }
            Text(file.substringAfterLast('/'), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 1)
            if (editable && current == null) TextButton({ edit = start }) { Text(stringResource(R.string.action_edit)) }
            if (text?.str("text") != null && current == null) TextButton({ translating = true }) { Text(stringResource(R.string.work_translate)) }
            if (Regex("\\.(csv|tsv)$", RegexOption.IGNORE_CASE).containsMatchIn(file)) TextButton({ scope.launch {
                runCatching { repository.read("owner.tables.preview", buildJsonObject { put("sessionId", sessionId); put("rootId", rootId); put("path", file) }) as JsonObject }.onSuccess { table = it }.onFailure { error = it.message }
            } }) { Text(stringResource(R.string.work_columns)) }
        }
        // §15.2: what a table holds before it is analyzed: columns, types, missing values, problems.
        table?.let { preview -> AlertDialog({ table = null }, title = { Text(stringResource(R.string.work_rows, preview.num("rows") ?: 0)) }, text = {
            Column(verticalArrangement = Arrangement.spacedBy(PALLayout.tight)) {
                preview.list("columns").forEach { column -> Text("${column.str("name")} · ${column.str("type")}" + (column.num("missing")?.takeIf { it > 0 }?.let { " · " + strings.getString(R.string.column_missing, it) } ?: "") + (column.str("example")?.let { " · " + strings.getString(R.string.column_example, it) } ?: ""), style = MaterialTheme.typography.bodySmall) }
                preview.strings("problems").forEach { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            }
        }, confirmButton = { TextButton({ table = null }) { Text(stringResource(R.string.action_close)) } }) }
        // §16.3: the translation is a new linked file in this conversation's Library; this file is not changed.
        if (translating) AlertDialog({ translating = false }, title = { Text(stringResource(R.string.work_translate_2, file.substringAfterLast('/'))) }, text = {
            Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                OutlinedTextField(language, { language = it.take(40) }, singleLine = true, label = { Text(stringResource(R.string.work_into_for_example_german)) })
                OutlinedTextField(glossary, { glossary = it }, minLines = 2, label = { Text(stringResource(R.string.work_glossary_term_translation_one_per_line_optional)) })
                Text(stringResource(R.string.work_the_translation_is_saved_as_a_new_file), style = MaterialTheme.typography.bodySmall)
            }
        }, confirmButton = { Button({ translating = false; scope.launch {
            info = strings.getString(R.string.work_translating_on_the_desktop)
            val pairs = glossary.lines().mapNotNull { line -> line.split('=', limit = 2).takeIf { it.size == 2 && it[0].isNotBlank() }?.let { buildJsonObject { put("source", it[0].trim()); put("target", it[1].trim()) } } }
            runCatching { repository.mutate("owner.translate", buildJsonObject { put("sessionId", sessionId); put("targetLanguage", language.trim()); put("input", buildJsonObject { put("kind", "file"); put("rootId", rootId); put("path", file) }); if (pairs.isNotEmpty()) put("glossary", JsonArray(pairs)) }, strings.getString(R.string.work_translate_2, file)) as JsonObject }
                .onSuccess { result -> info = result.str("summary"); if (result.str("status") != "completed") { error = result.str("summary"); info = null } }.onFailure { error = it.message; info = null }
        } }, enabled = language.isNotBlank()) { Text(stringResource(R.string.work_translate)) } }, dismissButton = { TextButton({ translating = false }) { Text(stringResource(R.string.action_cancel)) } })
        Text("${root?.str("path").orEmpty()}/$file", Modifier.padding(horizontal = PALLayout.groupGap), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Status(error, info)
        if (current != null) {
            OutlinedTextField(current.text, { edit = current.copy(text = it) }, Modifier.weight(1f).fillMaxWidth().padding(PALLayout.small), textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
            Row(Modifier.padding(PALLayout.small), horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                OutlinedButton({ edit = null }) { Text(stringResource(R.string.desktop_discard)) }
                Button({
                    saving = true; error = null
                    scope.launch {
                        // The owner's own edit, checked against the version shown: a newer desktop change is never overwritten.
                        runCatching { signed(activity, repository, "workbench.changes.propose", buildJsonObject {
                            put("sessionId", sessionId); put("apply", true); put("reason", "Edited on the phone")
                            put("operations", buildJsonArray { add(buildJsonObject { put("kind", "patch_text"); put("rootId", rootId); put("path", file); put("baseVersion", current.version); put("content", current.text) }) })
                        }, strings.getString(R.string.work_save_2, file.substringAfterLast('/'))) as JsonObject }
                            .onSuccess { value -> val applied = value.obj("applied"); info = if (applied?.str("status") == "applied" || applied?.str("state") == "applied" || applied != null) strings.getString(R.string.work_saved_on_the_desktop) else strings.getString(R.string.work_proposed_for_review); edit = null; load() }
                            .onFailure { error = it.message + strings.getString(R.string.work_reload_to_see_the_desktops_current_version_your) }
                        saving = false
                    }
                }, enabled = !saving) { Text(if (saving) stringResource(R.string.computer_saving) else stringResource(R.string.action_save)) }
            }
        } else {
            OutlinedTextField(find, { find = it }, Modifier.fillMaxWidth().padding(horizontal = PALLayout.small), singleLine = true, placeholder = { Text(stringResource(R.string.work_find_in_this_file)) })
            val lines = text?.str("text")?.split('\n') ?: emptyList()
            val first = (text?.num("startLine") ?: 1).toInt().coerceAtLeast(1)
            if (text?.isTrue("binary") == true) Text(text?.str("note").orEmpty(), Modifier.padding(PALLayout.groupGap))
            SelectionContainer(Modifier.weight(1f)) {
                LazyColumn(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
                    itemsIndexed(lines) { index, line ->
                        val hit = find.isNotBlank() && line.contains(find, ignoreCase = true)
                        Text(buildAnnotatedString {
                            withStyle(SpanStyle(color = MaterialTheme.colorScheme.onSurfaceVariant)) { append("%5d  ".format(first + index)) }
                            if (hit) withStyle(SpanStyle(background = MaterialTheme.colorScheme.tertiaryContainer)) { append(line) } else append(line)
                        }, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, softWrap = false)
                    }
                }
            }
            if (text?.isTrue("truncated") == true) Text(stringResource(R.string.work_showing_the_first_lines_larger_files_open_read, lines.size), Modifier.padding(PALLayout.small), style = MaterialTheme.typography.bodySmall)
        }
    }
}

// ── Changes ──────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun ChangesTab(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    var sets by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var review by remember { mutableStateOf<JsonObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var info by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    fun load() = scope.launch { runCatching { repository.read("workbench.changes.list", buildJsonObject { put("sessionId", sessionId) }) }.onSuccess { sets = it.objects() }.onFailure { error = it.message } }
    fun open(id: String) = scope.launch { runCatching { repository.read("workbench.changes.review", buildJsonObject { put("sessionId", sessionId); put("changeSetId", id) }) as JsonObject }.onSuccess { review = it }.onFailure { error = it.message } }
    LaunchedEffect(sessionId) { load() }
    LaunchedEffect(state.cursor) { load() }
    BackHandler(enabled = review != null) { review = null; load() }
    val current = review
    if (current != null) {
        val id = current.str("id").orEmpty(); val status = current.str("status").orEmpty()
        Column(Modifier.fillMaxSize()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton({ review = null; load() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.work_back_to_changes)) }
                Text(current.str("reason") ?: stringResource(R.string.work_proposed_changes), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 2)
            }
            Status(error, info)
            if (current.isTrue("complete").not()) Text(current.str("incompleteReason") ?: stringResource(R.string.work_this_review_is_incomplete_applying_is_not_offered), Modifier.padding(horizontal = PALLayout.groupGap), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            current.str("blockedBecause")?.let { Text(it, Modifier.padding(horizontal = PALLayout.groupGap), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                items(current.list("operations")) { op ->
                    Surface(border = BorderStroke(PALLayout.hairline, MaterialTheme.colorScheme.outlineVariant), shape = MaterialTheme.shapes.small) {
                        Column(Modifier.padding(PALLayout.small).fillMaxWidth()) {
                            Text("${op.str("label") ?: op.str("kind")} · ${op.str("path") ?: op.str("to").orEmpty()}", fontWeight = FontWeight.SemiBold)
                            op.obj("outcome")?.str("state")?.let { Text(stringResource(R.string.work_outcome, it), style = MaterialTheme.typography.bodySmall) }
                            op.obj("review")?.strings("notes")?.forEach { note -> Text(note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                            op.obj("review")?.str("diff")?.takeIf { it.isNotBlank() }?.let { diff ->
                                SelectionContainer {
                                    Column(Modifier.horizontalScroll(rememberScrollState())) {
                                        diff.lines().take(800).forEach { line ->
                                            val colour = when { line.startsWith("+") && !line.startsWith("+++") -> MaterialTheme.colorScheme.primary; line.startsWith("-") && !line.startsWith("---") -> MaterialTheme.colorScheme.error; else -> MaterialTheme.colorScheme.onSurface }
                                            Text(line, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = colour, softWrap = false)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Row(Modifier.padding(PALLayout.groupGap), horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                if (status == "pending") {
                    Button({ busy = true; scope.launch {
                        runCatching { signed(activity, repository, "workbench.changes.apply", buildJsonObject { put("sessionId", sessionId); put("changeSetId", id); put("digest", current.str("digest").orEmpty()) }, strings.getString(R.string.work_apply_these_changes_on_the_desktop)) }
                            .onSuccess { info = strings.getString(R.string.work_applied_per_file_outcomes_are_shown_above); open(id) }.onFailure { error = it.message }
                        busy = false } }, enabled = !busy && current.isTrue("approvable")) { Text(stringResource(R.string.computer_apply_2)) }
                    OutlinedButton({ scope.launch { runCatching { repository.mutate("workbench.changes.decline", buildJsonObject { put("sessionId", sessionId); put("changeSetId", id) }) }.onSuccess { review = null; load() }.onFailure { error = it.message } } }, enabled = !busy) { Text(stringResource(R.string.work_decline)) }
                }
                if (status == "applied" || status == "partial") OutlinedButton({ busy = true; scope.launch {
                    runCatching { signed(activity, repository, "workbench.changes.undo", buildJsonObject { put("sessionId", sessionId); put("changeSetId", id) }, strings.getString(R.string.work_undo_these_changes)) }
                        .onSuccess { info = strings.getString(R.string.work_undo_proposed_as_a_new_change_review_it) ; review = null; load() }.onFailure { error = it.message }
                    busy = false } }, enabled = !busy) { Text(stringResource(R.string.annotation_undo)) }
            }
        }
        return
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        item { Status(error, null) }
        if (sets.isEmpty()) item { Text(stringResource(R.string.work_no_proposed_changes_in_this_conversation), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        item { TrashList(repository, state, activity, sessionId) { restored -> load(); restored?.let { open(it) } } }
        keyedItems(sets, { it.str("id").orEmpty() }) { set ->
            ListItem(headlineContent = { Text(set.str("reason") ?: stringResource(R.string.work_proposed_changes), maxLines = 2) },
                supportingContent = { Text(listOfNotNull(set.str("status"), set.obj("totals")?.int("operations")?.toString(), set.str("origin")).joinToString(" · ") + if (set.isTrue("pendingApproval")) stringResource(R.string.work_waiting_for_your_answer) else "") },
                modifier = Modifier.clickable { open(set.str("id").orEmpty()) })
        }
    }
}

// ── Library (artifacts) ──────────────────────────────────────────────────────────────────────────

@Composable
private fun LibraryTab(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String, useInCodeLab: (String,String)->Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var items by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var thumbs by remember { mutableStateOf<Map<String, android.graphics.Bitmap>>(emptyMap()) }
    var selected by remember { mutableStateOf<JsonObject?>(null) }
    var preview by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var annotating by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var info by remember { mutableStateOf<String?>(null) }
    var progress by remember { mutableStateOf<Float?>(null) }
    var pendingSave by remember { mutableStateOf<Pair<String, ByteArray>?>(null) }
    var inference by remember { mutableStateOf<Pair<JsonObject, JsonObject>?>(null) }
    var originalFilesOpen by remember { mutableStateOf(false) }
    var selecting by rememberSaveable(sessionId) { mutableStateOf(false) }
    var chosenIds by rememberSaveable(sessionId) { mutableStateOf(emptyList<String>()) }
    var blankCanvas by remember { mutableStateOf(false) }
    fun load() = scope.launch {
        runCatching { repository.read("workbench.artifacts.list", buildJsonObject { put("sessionId", sessionId); put("limit", 60) }) }
            .onSuccess { value -> items = (value as? JsonObject)?.list("artifacts") ?: value.objects() }.onFailure { error = it.message }
    }
    LaunchedEffect(sessionId) { load() }
    LaunchedEffect(items) {
        for (item in items.filter { it.obj("latest")?.str("kind") in setOf("image", "plot") }.take(24)) {
            val id = item.str("id") ?: item.str("artifactId") ?: continue
            if (thumbs.containsKey(id)) continue
            runCatching { repository.read("workbench.artifacts.thumbnail", buildJsonObject { put("sessionId", sessionId); put("artifactId", id); put("size", 192) }) as JsonObject }.getOrNull()?.str("data")?.let { data ->
                val image = withContext(Dispatchers.Default) { decodePicture(data) }
                image?.let { bitmap -> thumbs = thumbs + (id to bitmap) }
            }
        }
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri: Uri? ->
        val pending = pendingSave; pendingSave = null
        if (uri != null && pending != null) scope.launch {
            runCatching { withContext(Dispatchers.IO) { context.contentResolver.openOutputStream(uri)?.use { it.write(pending.second) } ?: error(strings.getString(R.string.work_could_not_open_the_chosen_file)) } }
                .onSuccess { info = strings.getString(R.string.work_saved_to_this_phone, pending.first) }.onFailure { error = it.message }
        }
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri != null) scope.launch {
            error = null; progress = 0f
            try {
                val (name, bytes) = withContext(Dispatchers.IO) {
                    val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } ?: strings.getString(R.string.work_phone_file)
                    name to (context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: error(strings.getString(R.string.work_could_not_read_that_file)))
                }
                require(bytes.size <= 100 * 1024 * 1024) { strings.getString(R.string.work_send_files_up_to_100_mb) }
                val mime = context.contentResolver.getType(uri) ?: "application/octet-stream"
                uploadToDesktop(activity, repository, sessionId, name, mime, bytes) { done, total -> progress = done.toFloat() / total.coerceAtLeast(1) }
                info = strings.getString(R.string.work_is_now_in_this_conversations_library_on_the, name); load()
            } catch (cancelled: CancellationException) { throw cancelled } catch (failure: Throwable) { error = failure.message }
            progress = null
        }
    }
    BackHandler(enabled = selected != null) {
        if (annotating) annotating = false else { selected = null; preview = null }
    }
    val current = selected
    if (current != null) {
        val id = current.str("id") ?: current.str("artifactId").orEmpty(); val latest = current.obj("latest")
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton({ selected = null; preview = null }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.work_back_to_the_library)) }
                Text(current.str("name") ?: latest?.str("name").orEmpty(), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 2)
            }
            Text("${latest?.str("mime").orEmpty()} · ${byteSize(latest?.num("bytes"))} · ${latest?.str("source").orEmpty()}", style = MaterialTheme.typography.bodySmall)
            Status(error, info)
            progress?.let { LinearProgressIndicator({ it }, Modifier.fillMaxWidth()) }
            val dims = latest?.obj("image")
            if (annotating) preview?.let { shown -> AnnotateImage(shown, dims?.int("width") ?: shown.width, dims?.int("height") ?: shown.height, { annotating = false }) { png ->
                annotating = false
                scope.launch {
                    val inline = "data:image/png;base64," + android.util.Base64.encodeToString(png, android.util.Base64.NO_WRAP)
                    runCatching {
                        if (inline.length <= 900_000) signed(activity, repository, "workbench.images.saveEdit", buildJsonObject { put("sessionId", sessionId); put("artifactId", id); latest?.str("versionId")?.let { put("versionId", it) }; put("layer", inline) }, strings.getString(R.string.work_save_your_drawing_as_a_new_version))
                        else {
                            val uploaded = uploadToDesktop(activity, repository, sessionId, "layer.png", "image/png", png, purpose = "layer")
                            signed(activity, repository, "workbench.images.saveEdit", buildJsonObject { put("sessionId", sessionId); put("artifactId", id); latest?.str("versionId")?.let { put("versionId", it) }; put("layerTransferId", uploaded.str("transferId").orEmpty()) }, strings.getString(R.string.work_save_your_drawing_as_a_new_version))
                        }
                    }.onSuccess { info = strings.getString(R.string.work_saved_as_a_new_version_the_earlier_one); preview = null; load() }.onFailure { error = it.message }
                }
            } }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                if (latest?.str("kind") == "image" && preview != null && dims != null) OutlinedButton({ annotating = true }) { Text(stringResource(R.string.work_draw_on_it)) }
                if (latest?.str("kind") in setOf("image", "plot")) OutlinedButton({ scope.launch {
                    runCatching {
                        val (_, bytes) = downloadArtifact(strings, repository, sessionId, id, null, "preview")
                        withContext(Dispatchers.Default) { decodeForDisplay(bytes, 2048) } ?: error(strings.getString(R.string.library_preview_unavailable))
                    }.onSuccess { image -> if (selected === current) preview = image }.onFailure { if (selected === current) error = it.message }
                } }) { Text(stringResource(R.string.work_show_preview)) }
                Button({ progress = 0f; scope.launch {
                    runCatching { downloadArtifact(strings, repository, sessionId, id, null, "original") { done, total -> progress = done.toFloat() / total.coerceAtLeast(1) } }
                        .mapCatching { (meta, bytes) -> pendingSave = (meta.str("name") ?: "download") to bytes; save.launch(meta.str("name") ?: "download") }.onFailure { error = it.message }
                    progress = null } }) { Text(stringResource(R.string.work_download_original)) }
                if (latest?.str("mime")?.startsWith("audio/") == true || latest?.str("mime")?.startsWith("video/") == true) OutlinedButton({ scope.launch {
                    runCatching {
                        val (meta, bytes) = downloadArtifact(strings, repository, sessionId, id, latest.str("versionId"), "original")
                        val uri = withContext(Dispatchers.IO) { sharedFile(context, meta.str("name") ?: current.str("name") ?: "media", "media", bytes) }
                        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, latest.str("mime") ?: "application/octet-stream").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        context.startActivity(Intent.createChooser(view, "Open media with"))
                    }.onFailure { error = it.message }
                } }) { Text("Open in app…") }
                OutlinedButton({ scope.launch { runCatching { repository.mutate("workbench.artifacts.useInDraft", buildJsonObject { put("sessionId", sessionId); put("artifactId", id) }) }.onSuccess { info = strings.getString(R.string.work_added_to_the_conversations_desktop_draft) }.onFailure { error = it.message } } }) { Text(stringResource(R.string.work_use_in_draft)) }
                if (latest?.str("mime") == "application/pdf" && state.supports("owner.originalFiles.upload")) OutlinedButton({ scope.launch {
                    val session = state.sessions.firstOrNull { it.id == sessionId }
                    val draft = session?.let(state::draft)?.text.orEmpty()
                    runCatching {
                        requireNotNull(session) { "The conversation is no longer available" }
                        require(draft.isNotBlank()) { "Write the message to send with this original PDF first" }
                        val listed = repository.request("owner.connections.list", buildJsonObject {})
                        val connections = (listed as? JsonObject)?.list("connections") ?: listed.objects()
                        val account = session.connectionId?.let { selected -> connections.firstOrNull { it.str("id") == selected } }
                        if (session.connectionId != null) requireNotNull(account) { "The selected provider account is no longer available" }
                        val connectionRevision = account?.num("revision") ?: 0
                        val providerLabel = state.traits(session.provider).label
                        val accountLabel = account?.str("name") ?: session.connectionName ?: "default account"
                        val uploaded = signed(activity, repository, "owner.originalFiles.upload", buildJsonObject {
                            put("sessionId", sessionId); put("artifactId", id); latest.str("versionId")?.let { put("versionId", it) }
                            put("expectedSessionRevision", session.configRevision); put("expectedConnectionRevision", connectionRevision); put("acknowledgeUpload", true)
                        }, "Upload this original PDF to $providerLabel · $accountLabel") as JsonObject
                        val handle = uploaded.obj("handle")?.str("id") ?: uploaded.str("id") ?: error("The provider file handle is missing")
                        val action = repository.prepareSend(sessionId, draft, originalFiles = listOf(handle))
                        authenticated(activity, repository, action, "Send this message with the original PDF to $providerLabel · $accountLabel")
                        val submittedRevision = action.params.str("expectedDraftRevision").orEmpty()
                        val sentAttachments = repository.state.value.attachments.filter { it.sessionId == sessionId }.mapTo(HashSet(), dev.otectus.pmc.mobile.data.LocalAttachment::id)
                        repository.clearAcceptedDraft(sessionId, draft, sentAttachments, submittedRevision)
                    }.onSuccess { info = "Sent the current draft with the original PDF" }.onFailure { error = it.message }
                } }) { Text("Send original PDF") }
                if (state.supports("owner.originalFiles.list")) OutlinedButton({ originalFilesOpen = true }) { Text("Provider PDF copies…") }
                OutlinedButton({ latest?.str("versionId")?.let { useInCodeLab(id,it) } }, enabled = !latest?.str("versionId").isNullOrBlank()) { Text("Use in Code Lab") }
                if (state.supports("owner.providerInference.run") || (latest?.str("mime") == "application/pdf" && state.supports("owner.providerInference.mistralOcr"))) OutlinedButton({ latest?.let { inference = current to it } }) { Text("Provider analysis") }
                OutlinedButton({ scope.launch { runCatching { repository.mutate("workbench.artifacts.update", buildJsonObject { put("sessionId", sessionId); put("artifactId", id); put("pinned", !current.isTrue("pinned")) }) }.onSuccess { info = if (current.isTrue("pinned")) strings.getString(R.string.work_unpinned) else strings.getString(R.string.session_pinned); load() }.onFailure { error = it.message } } }) { Text(if (current.isTrue("pinned")) stringResource(R.string.work_unpin) else stringResource(R.string.work_pin)) }
            }
            preview?.let { Image(it.asImageBitmap(), stringResource(R.string.work_preview), Modifier.fillMaxWidth().heightIn(max = PALLayout.desktopPreviewHeight)) }
            ArtifactToolsRow(repository, state, activity, sessionId, current, preview, { info = it; error = null }, { load() }, { selected = null; preview = null; load() })
            inference?.let { (artifact, version) -> ProviderInferenceDialog(activity, repository, state, sessionId, artifact, version, { inference = null }) { info = it; inference = null } }
            Text(stringResource(R.string.work_downloads_are_verified_against_the_desktops_copy_before), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (originalFilesOpen) OriginalFilesDialog(activity, repository, sessionId) { originalFilesOpen = false }
        return
    }
    if (blankCanvas) BlankCanvas(repository, activity, sessionId, { blankCanvas = false }) { message -> blankCanvas = false; info = message; load() }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                Button({ pick.launch("*/*") }, enabled = progress == null) { Icon(Icons.Default.Add, null); Text(stringResource(R.string.work_send_a_file_from_this_phone)) }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                if (state.supports("workbench.images.sketch")) TextButton({ blankCanvas = true }) { Text(stringResource(R.string.tools_sketch)) }
                if (items.isNotEmpty() && !selecting) TextButton({ selecting = true; chosenIds = emptyList() }) { Text(stringResource(R.string.tools_select)) }
            }
            if (selecting) SelectionTools(repository, state, activity, sessionId, items.filter { (it.str("id") ?: it.str("artifactId")) in chosenIds }, { info = it; error = null }, { error = it }) { selecting = false; chosenIds = emptyList(); load() }
            progress?.let { LinearProgressIndicator({ it }, Modifier.fillMaxWidth().padding(top = PALLayout.small)) }
            Status(error, info)
        }
        if (items.isEmpty()) item { Text(stringResource(R.string.work_nothing_in_this_conversations_library_yet), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        keyedItems(items, { it.str("id") ?: it.str("artifactId").orEmpty() }) { item ->
            val id = item.str("id") ?: item.str("artifactId").orEmpty(); val latest = item.obj("latest")
            ListItem(headlineContent = { Text(item.str("name") ?: latest?.str("name").orEmpty(), maxLines = 1) },
                supportingContent = { Text("${latest?.str("kind").orEmpty()} · ${byteSize(latest?.num("bytes"))}" + if (item.isTrue("pinned")) stringResource(R.string.work_pinned) else "") },
                leadingContent = { Box(Modifier.size(PALLayout.target), contentAlignment = Alignment.Center) { thumbs[id]?.let { Image(it.asImageBitmap(), null, Modifier.fillMaxSize()) } ?: Icon(Icons.Default.Star, null) } },
                trailingContent = if (selecting) ({ Checkbox(id in chosenIds, null) }) else null,
                modifier = if (selecting) Modifier.toggleable(id in chosenIds, role = Role.Checkbox) { on -> chosenIds = if (on) (chosenIds + id).take(50) else chosenIds - id }
                    else Modifier.clickable { selected = item; preview = null; error = null; info = null })
        }
    }
}

@Composable
private fun OriginalFilesDialog(activity: FragmentActivity, repository: PALRepository, sessionId: String, dismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var handles by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var confirm by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    fun load() = scope.launch {
        runCatching { repository.request("owner.originalFiles.list", buildJsonObject { put("sessionId", sessionId) }) }
            .onSuccess { value -> handles = (value as? JsonObject)?.list("files") ?: value.objects(); message = null }
            .onFailure { message = it.message }
    }
    LaunchedEffect(sessionId) { load() }
    AlertDialog(
        onDismissRequest = { if (!busy) dismiss() },
        title = { Text("Provider PDF copies") },
        text = { Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            Text("These are original PDFs uploaded to the conversation provider. Removing one deletes the provider copy; it does not remove the Library artifact or a separate xAI collection member.", style = MaterialTheme.typography.bodySmall)
            if (handles.isEmpty() && message == null) Text("No provider PDF copies are recorded for this conversation.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            handles.forEach { handle ->
                val id = handle.str("id").orEmpty()
                Surface(shape = MaterialTheme.shapes.small, border = BorderStroke(PALLayout.hairline, MaterialTheme.colorScheme.outlineVariant)) {
                    Column(Modifier.fillMaxWidth().padding(PALLayout.small)) {
                        Text(handle.str("name").orEmpty(), style = MaterialTheme.typography.labelLarge)
                        Text("${handle.str("provider").orEmpty()} · ${handle.str("state").orEmpty()}" + (handle.str("remoteId")?.let { " · $it" } ?: ""), style = MaterialTheme.typography.bodySmall)
                        TextButton({
                            if (confirm != id) confirm = id else {
                                busy = true; message = null
                                scope.launch { runCatching { signed(activity, repository, "owner.originalFiles.remove", buildJsonObject { put("sessionId", sessionId); put("id", id) }, "Delete ${handle.str("name")} from ${handle.str("provider")}") }
                                    .onSuccess { confirm = ""; message = "Provider copy removed"; load() }.onFailure { message = it.message }; busy = false }
                            }
                        }, enabled = !busy && handle.str("state") != "deleted") { Text(if (confirm == id) "Confirm provider deletion" else "Remove provider copy") }
                    }
                }
            }
            message?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        } },
        confirmButton = { TextButton(dismiss, enabled = !busy) { Text("Done") } },
    )
}

// ── Runs ─────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun RunsTab(repository: PALRepository, state: MobileState, activity: FragmentActivity, sessionId: String, pendingArtifact: String, pendingVersion: String, consumedPending: () -> Unit, openSettings: () -> Unit) {
    val strings = androidx.compose.ui.platform.LocalResources.current

    val scope = rememberCoroutineScope()
    var runs by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var code by rememberSaveable(sessionId) { mutableStateOf("") }
    var prompt by rememberSaveable(sessionId) { mutableStateOf("") }
    var connections by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var connectionId by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var info by remember { mutableStateOf<String?>(null) }
    var confirmBilling by remember { mutableStateOf<String?>(null) }
    var language by rememberSaveable(sessionId) { mutableStateOf("python") }
    var purpose by rememberSaveable(sessionId) { mutableStateOf("Run from PMC Mobile") }
    var parametersText by rememberSaveable(sessionId) { mutableStateOf("{}") }
    var artifacts by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var inputJson by rememberSaveable(sessionId) { mutableStateOf("[]") }
    val selectedInputs = remember(inputJson) { runCatching { Json.parseToJsonElement(inputJson) }.getOrNull().objects() }
    var parentRun by rememberSaveable(sessionId) { mutableStateOf("") }
    var analysisId by rememberSaveable(sessionId) { mutableStateOf("") }
    var recipeId by rememberSaveable(sessionId) { mutableStateOf("") }
    var inspect by remember(sessionId) { mutableStateOf<JsonObject?>(null) }
    var pendingRun by remember { mutableStateOf<JsonObject?>(null) }
    var reviewWarnings by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var sharedPython by rememberSaveable(sessionId) { mutableStateOf(false) }
    var recompute by rememberSaveable(sessionId) { mutableStateOf(false) }
    var notify by rememberSaveable(sessionId) { mutableStateOf(false) }
    var question by rememberSaveable(sessionId) { mutableStateOf("") }
    var proposal by remember { mutableStateOf<JsonObject?>(null) }
    var proposalBase by remember { mutableStateOf("") }
    var proposalMode by remember { mutableStateOf("") }
    var saved by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var selectedRun by rememberSaveable(sessionId) { mutableStateOf<String?>(null) }
    var runDetail by remember { mutableStateOf<JsonObject?>(null) }
    var history by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var projectHistory by rememberSaveable(sessionId) { mutableStateOf(false) }
    var historySearch by rememberSaveable(sessionId) { mutableStateOf("") }
    var historyBefore by remember(sessionId, historySearch, projectHistory) { mutableStateOf("") }
    var historyHasMore by remember { mutableStateOf(false) }
    var selectedOwner by rememberSaveable(sessionId) { mutableStateOf(sessionId) }
    var selectedKind by rememberSaveable(sessionId) { mutableStateOf("") }
    var compareLeft by rememberSaveable(sessionId) { mutableStateOf("") }
    var compareRight by rememberSaveable(sessionId) { mutableStateOf("") }
    var comparison by remember { mutableStateOf<JsonObject?>(null) }
    var labStatus by remember { mutableStateOf<JsonObject?>(null) }
    var commanding by rememberSaveable(sessionId) { mutableStateOf(false) }
    var sessionOpen by rememberSaveable(sessionId) { mutableStateOf(false) }
    var making by rememberSaveable(sessionId) { mutableStateOf(false) }
    var stepsJson by rememberSaveable(sessionId) { mutableStateOf("[]") }
    val steps = remember(stepsJson) { runCatching { Json.parseToJsonElement(stepsJson) }.getOrNull().objects() }
    LaunchedEffect(pendingArtifact, pendingVersion) {
        if (pendingArtifact.isNotBlank() && pendingVersion.isNotBlank()) {
            val ref = buildJsonObject { put("artifactId", pendingArtifact); put("versionId", pendingVersion) }
            if (selectedInputs.none { it.str("artifactId") == pendingArtifact && it.str("versionId") == pendingVersion })
                if (selectedInputs.size < 8) inputJson = JsonArray(selectedInputs + ref).toString()
                else error = strings.getString(R.string.lab_input_limit)
            consumedPending()
        }
    }
    val projectId = state.sessions.firstOrNull { it.id == sessionId }?.projectId
    fun load() = scope.launch { runCatching { repository.read("workbench.operations.list", buildJsonObject { put("sessionId", sessionId); put("limit", 40) }) }.onSuccess { runs = it.objects() }.onFailure { error = it.message } }
    LaunchedEffect(sessionId) {
        load()
        runCatching { repository.request("workbench.codelab.status", buildJsonObject { put("sessionId", sessionId) }) as JsonObject }.onSuccess { labStatus = it }.onFailure { error = it.message }
        runCatching { repository.request("workbench.artifacts.list", buildJsonObject { put("sessionId", sessionId); put("limit", 50) }) }.onSuccess { value -> artifacts = (value as? JsonObject)?.list("artifacts") ?: value.objects() }.onFailure { error = it.message }
        runCatching { repository.request("workbench.codelab.library", buildJsonObject { put("sessionId", sessionId) }) }.onSuccess { saved = it.objects() }.onFailure { error = it.message }

        runCatching { repository.read("workbench.images.connections", buildJsonObject {}) as JsonObject }.onSuccess { value -> connections = value.list("connections").filter { it.isTrue("enabled") }; if (connectionId.isEmpty()) connectionId = connections.firstOrNull()?.str("id").orEmpty() }
    }
    LaunchedEffect(state.cursor) { load() }
    LaunchedEffect(sessionId, projectHistory, projectId, historySearch, historyBefore) {
        if (historyBefore.isBlank()) { history = emptyList(); historyHasMore = false }
        if (historySearch.isNotBlank()) kotlinx.coroutines.delay(240)
        try {
            val page = repository.read("workbench.operations.history", buildJsonObject {
                put("sessionId",sessionId); put("limit",25)
                if (projectHistory && projectId != null) put("project",projectId)
                if (historySearch.isNotBlank()) put("query",historySearch)
                if (historyBefore.isNotBlank()) put("before",historyBefore)
            }).objects()
            history = if (historyBefore.isBlank()) page else (history + page).distinctBy { it.str("operationId") }
            historyHasMore = page.size == 25
        } catch (cancelled: CancellationException) { throw cancelled } catch (failure: Exception) { error = failure.message }
    }
    LaunchedEffect(selectedRun, selectedOwner, selectedKind) {
        runDetail = null
        val id = selectedRun ?: return@LaunchedEffect
        try {
            do {
                val latest = repository.read("workbench.operations.get",buildJsonObject { put("sessionId",selectedOwner); put("operationId",id) }).jsonObject
                runDetail = latest
                val active = latest.str("state") in setOf("running","queued","dispatching","cancel_requested","planning","searching","reading","synthesizing")
                if (active) kotlinx.coroutines.delay(1500)
            } while (active)
        } catch (cancelled: CancellationException) { throw cancelled } catch (failure: Exception) { error = failure.message }
    }
    val selectedRecipe = labStatus?.list("recipes")?.find { it.str("id") == recipeId }
    val canRun = labStatus?.let { it.isTrue("enabled") && it.isTrue("available") } == true
    fun params() = Json.parseToJsonElement(parametersText).jsonObject
    fun updateFiles() = scope.launch {
        runCatching { repository.read("workbench.artifacts.list", buildJsonObject {
            put("sessionId",sessionId); put("project",true); put("limit",100)
        }).jsonObject.list("artifacts") }.onSuccess { artifacts = it }.onFailure { error = it.message }
    }
    fun setDraft(draft: JsonObject) {
        sharedPython = draft.isTrue("sharedPython")
        code = draft.str("code").orEmpty()
        stepsJson = JsonArray(draft.list("steps")).toString()
        purpose = draft.str("purpose") ?: purpose
        language = draft.str("language") ?: "python"
        parametersText = (draft["parameters"] ?: JsonObject(emptyMap())).toString()
        inputJson = JsonArray(draft.list("slots").ifEmpty { draft.list("inputs") }.map { slot -> buildJsonObject {
            put("artifactId",slot.str("artifactId")); put("versionId",slot.str("versionId"))
            if (slot["available"] == JsonPrimitive(false)) { put("missing",true); put("name",slot.str("name")) }
        } }).toString()
        parentRun = draft.str("parentId") ?: draft.str("operationId").orEmpty()
        analysisId = draft.str("id").orEmpty()
        recipeId = draft.str("recipeId") ?: labStatus?.list("recipes")?.find { it.str("code") == code }?.str("id").orEmpty()
        reviewWarnings = ""
        error = draft.strings("warnings").takeIf { it.isNotEmpty() }?.joinToString("\n")
        inspect = null
        updateFiles()
    }
    fun reviewPayload() = buildJsonObject {
        require(selectedInputs.none { it.isTrue("missing") }) { strings.getString(R.string.lab_missing_input) }
        put("sessionId", sessionId); put("inputs", JsonArray(selectedInputs)); put("parameters", params())
        put("code", code); put("language",language); put("steps",JsonArray(steps)); put("sharedPython",sharedPython && steps.isNotEmpty())
        if (parentRun.isNotEmpty()) put("parentId",parentRun)
        if (analysisId.isNotEmpty()) put("analysisId",analysisId)
    }
    suspend fun startRun(payload: JsonObject) {
        val result = signed(activity, repository, "workbench.codelab.run", payload, strings.getString(R.string.work_run_this_code_in_code_lab)).jsonObject
        parentRun = result.str("operationId").orEmpty()
        info = strings.getString(R.string.work_running_in_code_lab_on_the_desktop)
        load()
    }
    fun preflight(launch: Boolean) = scope.launch {
        busy = true
        try {
            val args = reviewPayload()
            val check = repository.read("workbench.codelab.preflight",args).jsonObject
            inspect = check
            val warnings = check.strings("warnings").joinToString("\n")
            error = null
            if (launch) {
                val run = buildJsonObject { args.forEach { (key,value) -> put(key,value) }; put("purpose",purpose); put("notify",notify); put("reuseSteps",recompute) }
                if (warnings.isBlank()) startRun(run) else { reviewWarnings = warnings; pendingRun = run }
            } else info = warnings
        } catch (failure: Exception) { error = failure.message } finally { busy = false }
    }
    fun ask(mode: String) = scope.launch {
        busy = true
        try {
            val original = code
            val result = signed(activity, repository, "workbench.codelab.assist", buildJsonObject {
                put("sessionId",sessionId); put("mode",mode); put("request",question); put("language",language); put("code",original)
                put("inputs",JsonArray(selectedInputs)); put("parameters",params())
                if (parentRun.isNotEmpty()) put("operationId",parentRun)
                if (analysisId.isNotEmpty()) put("analysisId",analysisId)
            }, strings.getString(R.string.lab_review)).jsonObject
            proposalBase = original; proposalMode = mode; proposal = result
        } catch (failure: Exception) { error = failure.message } finally { busy = false }
    }
    fun generate(acknowledge: Boolean) = scope.launch {
        error = null
        runCatching { signed(activity, repository, "workbench.images.generate", buildJsonObject {
            put("sessionId", sessionId); put("connectionId", connectionId); put("request", buildJsonObject { put("prompt", prompt); put("count", 1) }); if (acknowledge) put("acknowledgeBilling", true)
        }, strings.getString(R.string.work_generate_an_image_on_the_desktop)) }
            .onSuccess { info = strings.getString(R.string.work_started_on_the_desktop_its_result_appears_in); load() }
            .onFailure { failure -> if ((failure.message ?: "").contains("bill", ignoreCase = true) && !acknowledge) confirmBilling = failure.message else error = failure.message }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        item { Status(error, info) }
        item {
            Text(stringResource(R.string.work_analysis_code_lab), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            labStatus?.let { status ->
                Text(status.str("problem") ?: stringResource(if (canRun) R.string.work_codelab_ready else R.string.work_codelab_unavailable))
                if (!canRun) TextButton(onClick = openSettings) { Text(stringResource(R.string.lab_inspect_settings)) }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                TextButton({ scope.launch {
                    runCatching { repository.mutate("workbench.codelab.sample", buildJsonObject { put("sessionId",sessionId) }).jsonObject }
                        .onSuccess(::setDraft).onFailure { error = it.message }
                } }) { Text(stringResource(R.string.work_use_sample)) }
                labStatus?.list("recipes")?.forEach { r ->
                    FilterChip(recipeId == r.str("id"), {
                        recipeId = r.str("id").orEmpty(); code = r.str("code").orEmpty(); purpose = r.str("label").orEmpty()
                        language = "python"; stepsJson = "[]"; parentRun = ""; analysisId = ""; parametersText = "{}"
                    }, { Text(r.str("label").orEmpty()) })
                }
            }
            Text(stringResource(R.string.work_input_files), style = MaterialTheme.typography.labelMedium)
            selectedInputs.forEachIndexed { i, ref ->
                val file = artifacts.find { it.str("id") == ref.str("artifactId") }
                Text(stringResource(R.string.lab_pinned,i+1,if (ref.isTrue("missing")) strings.getString(R.string.lab_replace_input,ref.str("name")) else file?.str("name") ?: ref.str("artifactId").orEmpty(),ref.str("versionId").orEmpty().take(8)))
                Row {
                    if (i > 0) TextButton({ inputJson = JsonArray(selectedInputs.toMutableList().apply { add(i-1,removeAt(i)) }).toString(); inspect = null }) { Text(stringResource(R.string.lab_up)) }
                    TextButton({ inputJson = JsonArray(selectedInputs.filterIndexed { n,_ -> n != i }).toString(); inspect = null }) { Text(stringResource(R.string.action_remove)) }
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                artifacts.forEach { a ->
                    val id = a.str("id") ?: return@forEach
                    val version = a.str("latestVersionId") ?: return@forEach
                    val selected = selectedInputs.any { it.str("artifactId") == id && it.str("versionId") == version }
                    FilterChip(selected, {
                        val ref = buildJsonObject { put("artifactId",id); put("versionId",version) }
                        val next = selectedInputs.toMutableList()
                        val missing = next.indexOfFirst { it.isTrue("missing") }
                        if (selected) next.removeAll { it.str("versionId") == version } else if (missing >= 0) next[missing] = ref else next.add(ref)
                        inputJson = JsonArray(next).toString()
                        inspect = null
                    }, { Text(a.str("name") ?: id) }, enabled = selected || selectedInputs.size < 8 || selectedInputs.any { it.isTrue("missing") })
                }
            }
            TextButton({ preflight(false) }, enabled = !busy) { Text(stringResource(R.string.lab_review_inputs)) }
            selectedRecipe?.list("fields")?.forEach { field ->
                val key = field.str("key") ?: return@forEach
                val current = runCatching { params().str(key) }.getOrNull().orEmpty()
                fun setParam(v: String) { parametersText = JsonObject(runCatching { params().toMap() }.getOrDefault(emptyMap()) + (key to JsonPrimitive(v))).toString() }
                OutlinedTextField(current, ::setParam, Modifier.fillMaxWidth(), label = { Text(field.str("label") ?: key) })
                if (field.str("type") == "column") FlowRow {
                    inspect?.list("slots")?.firstOrNull()?.strings("columns")?.forEach { name -> FilterChip(current == name, { setParam(name) }, { Text(name) }) }
                }
            }
            CodeLabEditor(code, { code = it }, language, { language = it }, purpose, { purpose = it }, parametersText, { parametersText = it },
                steps, { stepsJson = JsonArray(it).toString() }, canRun && !busy) { preflight(true) }
            if (steps.isNotEmpty()) FilterChip(sharedPython,{ sharedPython = !sharedPython },{Text(stringResource(R.string.lab_share_python))})
            if (parentRun.isNotEmpty() && !sharedPython) FilterChip(recompute, { recompute = !recompute }, { Text(stringResource(R.string.lab_unchanged)) })
            FilterChip(notify, { notify = !notify }, { Text(stringResource(R.string.lab_notify)) })
            OutlinedTextField(question,{question=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.lab_question))})
            FlowRow {
                listOf("explain" to R.string.lab_explain, "revise" to R.string.lab_revise, "plan" to R.string.lab_plan).forEach { (mode,label) ->
                    TextButton({ ask(mode) }, enabled = !busy && question.isNotBlank()) { Text(stringResource(label)) }
                }
            }
            val grant = labStatus?.obj("grant")
            if (grant != null) Text(stringResource(R.string.lab_grant,(grant.int("maxRuns") ?: 0) - (grant.int("usedRuns") ?: 0)))
            if (canRun) TextButton({ scope.launch {
                runCatching {
                    val args = buildJsonObject { put("sessionId",sessionId); grant?.str("id")?.let { put("id",it) } }
                    if (grant == null) signed(activity,repository,"workbench.codelab.grant",args,strings.getString(R.string.lab_grant_runs))
                    else repository.mutate("workbench.codelab.revoke",args)
                    repository.read("workbench.codelab.status",buildJsonObject { put("sessionId",sessionId) }).jsonObject
                }.onSuccess { labStatus = it }.onFailure { error = it.message }
            } }) { Text(stringResource(if (grant == null) R.string.lab_grant_runs else R.string.lab_end_grant)) }
        }
        if (saved.isNotEmpty()) item {
            Text(stringResource(R.string.work_saved_analyses), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            saved.forEach { item -> Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(item.str("name") ?: item.str("id").orEmpty(), Modifier.weight(1f), maxLines = 1)
                TextButton({ scope.launch { runCatching { repository.request("workbench.codelab.load", buildJsonObject { put("sessionId", sessionId); put("id", item.str("id").orEmpty()) }) as JsonObject }.onSuccess { loaded ->
                    setDraft(loaded)
                }.onFailure { error = it.message } } }) { Text(stringResource(R.string.work_load)) }
                TextButton({ scope.launch { val days=if ((item.int("days") ?: 0)>0) 0 else 7; runCatching { signed(activity, repository, "workbench.codelab.schedule", buildJsonObject { put("sessionId", sessionId); put("id", item.str("id").orEmpty()); put("days", days) }, strings.getString(R.string.work_schedule_weekly)) }.onSuccess { value -> info = if(days==0) "Schedule disabled" else strings.getString(R.string.work_analysis_scheduled); runCatching { repository.request("workbench.codelab.library", buildJsonObject { put("sessionId",sessionId) }) }.onSuccess { saved=it.objects() } }.onFailure { error = it.message } } }) { Text(if ((item.int("days") ?: 0)>0) "Disable schedule" else stringResource(R.string.work_schedule_weekly)) }
                TextButton({ scope.launch { runCatching { repository.mutate("workbench.codelab.remove", buildJsonObject { put("sessionId", sessionId); put("id", item.str("id").orEmpty()) }) }.onSuccess { saved = saved.filterNot { entry -> entry.str("id") == item.str("id") } }.onFailure { error = it.message } } }) { Text(stringResource(R.string.work_remove_analysis)) }
            } }
        }
        if (connections.isNotEmpty()) item {
            Text(stringResource(R.string.work_create_an_image), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) { connections.forEach { c -> FilterChip(c.str("id") == connectionId, { connectionId = c.str("id").orEmpty() }, { Text(c.str("name") ?: stringResource(R.string.work_image_connection)) }) } }
            OutlinedTextField(prompt, { prompt = it }, Modifier.fillMaxWidth(), placeholder = { Text(stringResource(R.string.work_describe_the_image)) })
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                Button({ generate(false) }, enabled = prompt.isNotBlank() && connectionId.isNotEmpty()) { Text(stringResource(R.string.work_generate)) }
                if (state.supports("workbench.images.capabilities")) TextButton({ making = true }) { Text(stringResource(R.string.tools_more)) }
            }
        }
        if (state.supports("workbench.codelab.session")) item { OutlinedButton({ sessionOpen = true }, Modifier.fillMaxWidth().heightIn(min = PALLayout.target)) { Text(stringResource(R.string.lab_session)) } }
        if (state.supports("workbench.commands.run")) item { OutlinedButton({ commanding = true }, Modifier.fillMaxWidth().heightIn(min = PALLayout.target)) { Text(stringResource(R.string.tools_command)) } }
        item { Text(stringResource(R.string.work_runs_in_this_conversation), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall) }
        if (runs.isEmpty()) item { Text(stringResource(R.string.work_no_runs_yet), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        keyedItems(runs, { it.str("operationId") ?: it.str("id").orEmpty() }) { run ->
            val id = run.str("operationId") ?: run.str("id").orEmpty(); val state = run.str("state").orEmpty()
            ListItem(headlineContent = { Text(run.str("label") ?: run.str("kind").orEmpty(), maxLines = 2) },
                supportingContent = { Text(runState(state) + (run.str("message")?.let { " · $it" } ?: "")) },
                trailingContent = {
                    if (state in setOf("running", "queued", "dispatching", "awaiting_approval")) TextButton({ scope.launch { runCatching { repository.mutate("workbench.operations.cancel", buildJsonObject { put("sessionId", sessionId); put("operationId", id) }) }.onSuccess { load() }.onFailure { error = it.message } } }) { Text(stringResource(R.string.action_cancel)) }
                }, modifier = Modifier.clickable {
                    selectedKind = run.str("kind").orEmpty(); selectedOwner = sessionId; selectedRun = id
                })
        }
        runDetail?.let { detail -> item {
            Text(stringResource(R.string.work_run_details), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            Text(detail.str("label").orEmpty() + " · " + runState(detail.str("state").orEmpty()))
            detail.str("summary")?.let { Text(it) }
            detail.str("error")?.let { Text(it,color=MaterialTheme.colorScheme.error) }
            detail.obj("details")?.let { d -> SelectionContainer { Text(listOfNotNull(d.str("stdout"),d.str("stderr")).joinToString("\n"),style=MaterialTheme.typography.bodySmall.copy(fontFamily=FontFamily.Monospace)) } }
            if (state.supports("workbench.operations.retry") && detail.str("kind").orEmpty().startsWith("image.") && detail.str("state") in setOf("failed", "unknown", "interrupted", "cancelled", "expired"))
                RetryRun(repository, activity, selectedOwner, selectedRun.orEmpty(), detail.str("state") == "unknown", { error = it }) { info = strings.getString(R.string.work_started_on_the_desktop_its_result_appears_in); load() }
            if (detail.str("kind") == "codelab.run" && selectedOwner == sessionId) TextButton({ scope.launch {
                runCatching { repository.read("workbench.codelab.open",buildJsonObject { put("sessionId",sessionId);put("operationId",selectedRun) }).jsonObject }
                    .onSuccess(::setDraft).onFailure { error = it.message }
            } }) { Text(stringResource(R.string.lab_reopen)) }
            val outputs = detail.list("results").mapNotNull { it as? JsonObject }.filter { it.str("artifactId") != null && it.str("versionId") != null }
            if (outputs.isNotEmpty()) CodeLabResultExplorer(repository, activity, selectedOwner, outputs, selectedRun.takeIf { detail.str("kind") == "codelab.run" })
            if (detail.str("kind") == "codelab.run") Row { TextButton({ scope.launch { selectedRun?.let { id -> runCatching { signed(activity, repository, "workbench.codelab.save", buildJsonObject { put("sessionId", selectedOwner); put("operationId", id); put("name",detail.obj("details")?.str("purpose")?.take(120)?.ifBlank { purpose.take(120) } ?: purpose.take(120)) }, strings.getString(R.string.work_save_analysis)) }.onSuccess { runCatching { repository.request("workbench.codelab.library", buildJsonObject { put("sessionId", sessionId) }) }.onSuccess { saved = it.objects() } }.onFailure { error = it.message } } } }) { Text(stringResource(R.string.work_save_analysis)) }
                TextButton({ scope.launch { selectedRun?.let { id -> runCatching { signed(activity, repository, "workbench.codelab.export", buildJsonObject { put("sessionId", selectedOwner); put("operationId", id) }, strings.getString(R.string.work_export)) }.onSuccess { info = strings.getString(R.string.work_export_ready) }.onFailure { error = it.message } } } }) { Text(stringResource(R.string.work_export)) } }
        } }
        if (runs.size >= 2 || compareLeft.isNotBlank()) item {
            Text(stringResource(R.string.work_compare_runs), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small)) { runs.take(20).forEach { row -> val id = row.str("operationId") ?: row.str("id").orEmpty(); FilterChip(compareLeft == id, { compareLeft = id }, { Text("A ${id.takeLast(6)}") }); FilterChip(compareRight == id, { compareRight = id }, { Text("B ${id.takeLast(6)}") }) } }
            TextButton({ scope.launch { runCatching { repository.request("workbench.operations.compare", buildJsonObject { put("sessionId", sessionId); put("left", compareLeft); put("right", compareRight) }) as JsonObject }.onSuccess { comparison = it }.onFailure { error = it.message } } }, enabled = compareLeft.isNotBlank() && compareRight.isNotBlank() && compareLeft != compareRight) { Text(stringResource(R.string.work_compare)) }
            comparison?.list("differences")?.forEach { difference ->
                val d=difference as? JsonObject ?: return@forEach
                Text(d.str("field").orEmpty(), fontWeight=FontWeight.SemiBold)
                Text("Before: ${d["before"]}\nAfter: ${d["after"]}", style=MaterialTheme.typography.bodySmall.copy(fontFamily=FontFamily.Monospace))
            }
        }
        item {
            Text(stringResource(R.string.work_project_history), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
            OutlinedTextField(historySearch, { historySearch = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text(stringResource(R.string.lab_history_query)) })
            if (projectId != null) FilterChip(projectHistory, { projectHistory = !projectHistory }, { Text(stringResource(R.string.lab_across_project)) })
        }
        keyedItems(history, { "history:" + it.str("operationId") }) { row ->
            val id = row.str("operationId").orEmpty()
            ListItem(headlineContent = { Text(row.str("label").orEmpty()) },
                supportingContent = { Text(runState(row.str("state").orEmpty())) },
                modifier = Modifier.clickable {
                    selectedKind = row.str("kind").orEmpty(); selectedOwner = row.str("sessionId") ?: sessionId; selectedRun = id
                },
                trailingContent = { if (row.str("kind") != "research.run") TextButton({
                    if (compareLeft.isBlank() || compareRight.isNotBlank()) { compareLeft=id;compareRight="" } else compareRight=id
                }) { Text(stringResource(R.string.work_compare)) } })
        }
        if (historyHasMore) item { TextButton({ historyBefore = history.lastOrNull()?.str("cursor").orEmpty() }) { Text(stringResource(R.string.lab_older)) } }
    }
    if (sessionOpen) AnalysisSessionSheet(repository, state, activity, sessionId, { spec -> sessionOpen = false; setDraft(spec) }) { sessionOpen = false; load() }
    if (commanding) RunCommand(repository, activity, sessionId, { commanding = false }) { message -> commanding = false; info = message; error = null; load() }
    if (making) ImageMaker(repository, activity, sessionId, null, null, { making = false }) { message -> making = false; info = message; load() }
    pendingRun?.let { payload ->
        AlertDialog(onDismissRequest = { pendingRun = null }, title = { Text(stringResource(R.string.lab_check)) }, text = { Text(reviewWarnings) },
            confirmButton = { TextButton({ pendingRun = null; scope.launch { runCatching { startRun(payload) }.onFailure { error = it.message } } }) { Text(stringResource(R.string.lab_last_check)) } },
            dismissButton = { TextButton({pendingRun=null}) {Text(stringResource(R.string.action_cancel))} })
    }
    proposal?.let { proposed ->
        AlertDialog(onDismissRequest = { proposal=null }, title={ Text(stringResource(R.string.lab_review)) }, text={
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(proposed.str("explanation").orEmpty())
                proposed.strings("plan").forEach { Text(it) }
                SelectionContainer { Text(proposed.str("diff").orEmpty(),fontFamily=FontFamily.Monospace) }
            }
        }, confirmButton = {
            if (proposalMode == "revise") TextButton({
                if (code == proposalBase) {
                    code = proposed.str("code").orEmpty()
                    if (steps.isNotEmpty()) stepsJson = JsonArray(steps.toMutableList().apply { set(0,JsonObject(first() + ("code" to JsonPrimitive(code)))) }).toString()
                } else error = strings.getString(R.string.lab_stale_edit)
                proposal = null
            }) { Text(stringResource(R.string.lab_apply)) }
        }, dismissButton={TextButton({proposal=null}) {Text(stringResource(R.string.action_cancel))}})
    }
    confirmBilling?.let { message ->
        AlertDialog({ confirmBilling = null }, title = { Text(stringResource(R.string.work_this_image_service_may_bill_you)) }, text = { Text(message) },
            confirmButton = { Button({ confirmBilling = null; generate(true) }) { Text(stringResource(R.string.work_continue)) } }, dismissButton = { TextButton({ confirmBilling = null }) { Text(stringResource(R.string.action_cancel)) } })
    }
}

@Composable
private fun runState(state: String) = when (state) {
    "prepared" -> stringResource(R.string.status_prepared)
    "awaiting_approval" -> stringResource(R.string.status_waiting_for_your_approval)
    "queued" -> stringResource(R.string.status_queued)
    "dispatching" -> stringResource(R.string.status_sending)
    "running" -> stringResource(R.string.status_running)
    "cancel_requested" -> stringResource(R.string.status_cancelling)
    "completed" -> stringResource(R.string.status_complete)
    "failed" -> stringResource(R.string.status_failed)
    "cancelled" -> stringResource(R.string.status_cancelled)
    "declined" -> stringResource(R.string.status_declined)
    "expired" -> stringResource(R.string.status_expired)
    "interrupted" -> stringResource(R.string.status_interrupted)
    "unknown" -> stringResource(R.string.status_outcome_unknown)
    else -> state.orEmpty()
}
