@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package dev.otectus.pmc.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import dev.otectus.pmc.mobile.data.ConnectionState
import dev.otectus.pmc.mobile.data.MobileState
import dev.otectus.pmc.mobile.data.OwnerNegotiation
import dev.otectus.pmc.mobile.data.PALRepository
import dev.otectus.pmc.mobile.protocol.AnalysisReport
import dev.otectus.pmc.mobile.protocol.LinkGrant
import dev.otectus.pmc.mobile.protocol.LinkSharing
import dev.otectus.pmc.mobile.protocol.MinecraftOperation
import dev.otectus.pmc.mobile.protocol.MinecraftProfileResponse
import dev.otectus.pmc.mobile.protocol.MinecraftStatus
import dev.otectus.pmc.mobile.protocol.ParityArtifact
import dev.otectus.pmc.mobile.protocol.ParityChecks
import dev.otectus.pmc.mobile.protocol.ParityChoice
import dev.otectus.pmc.mobile.protocol.ParityReport
import dev.otectus.pmc.mobile.protocol.ResourceLayerEntry
import dev.otectus.pmc.mobile.protocol.ResourceResolution
import dev.otectus.pmc.mobile.protocol.Session
import dev.otectus.pmc.mobile.protocol.TargetIdentity
import dev.otectus.pmc.mobile.protocol.WireCodec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The Minecraft tools of a conversation's project, computed on the desktop without a model.
 * Every question goes through `mc.run`, which the phone can stop; a desktop without `minecraft.analysis.v1` answers the
 * two older calls instead. Evidence stays on the desktop: a message carries only the id of a report kept there.
 */
@Composable
internal fun MinecraftScreen(
    repository: PALRepository,
    state: MobileState,
    activity: FragmentActivity,
    preferredSessionId: String?,
    openConversation: (String) -> Unit,
) {
    val palette = LocalPmcPalette.current
    val scope = rememberCoroutineScope()
    val strings = LocalResources.current
    if (state.connection !is ConnectionState.Online) {
        RecoveryPage(state, repository::retry)
        return
    }
    if (!state.has(OwnerNegotiation.MINECRAFT_FEATURE)) {
        WorkNotice(
            stringResource(R.string.mc_not_supported_title),
            stringResource(R.string.mc_not_supported_detail),
        )
        return
    }

    val activeSessions = remember(state.sessions) {
        state.sessions.filter { !it.archived }.sortedWith(
            compareByDescending<Session> { it.minecraft }.thenByDescending { it.updated },
        )
    }
    var selectedSessionId by rememberSaveable {
        mutableStateOf(
            preferredSessionId?.takeIf { id -> activeSessions.any { it.id == id } }
                ?: activeSessions.firstOrNull { it.minecraft }?.id
                ?: activeSessions.firstOrNull()?.id.orEmpty(),
        )
    }
    var selectedProjectId by rememberSaveable {
        mutableStateOf(state.projects.firstOrNull()?.id.orEmpty())
    }
    LaunchedEffect(preferredSessionId, activeSessions) {
        if (preferredSessionId != null && activeSessions.any { it.id == preferredSessionId }) {
            selectedSessionId = preferredSessionId
        } else if (selectedSessionId.isNotEmpty() && activeSessions.none { it.id == selectedSessionId }) {
            selectedSessionId = activeSessions.firstOrNull { it.minecraft }?.id
                ?: activeSessions.firstOrNull()?.id.orEmpty()
        }
    }
    LaunchedEffect(state.projects) {
        if (selectedProjectId.isEmpty() || state.projects.none { it.id == selectedProjectId }) {
            selectedProjectId = state.projects.firstOrNull()?.id.orEmpty()
        }
    }

    val session = activeSessions.firstOrNull { it.id == selectedSessionId }
    val project = if (session == null) state.projects.firstOrNull { it.id == selectedProjectId } else null

    var refreshNonce by remember { mutableIntStateOf(0) }
    var status by remember { mutableStateOf<MinecraftStatus?>(null) }
    var identity by remember(selectedSessionId, selectedProjectId) { mutableStateOf<TargetIdentity?>(null) }
    var links by remember(selectedSessionId, selectedProjectId) { mutableStateOf<List<LinkGrant>>(emptyList()) }
    var selectedLinkId by rememberSaveable(selectedSessionId, selectedProjectId) { mutableStateOf<String?>(null) }
    var loadingTarget by remember { mutableStateOf(false) }
    var targetError by remember { mutableStateOf<String?>(null) }

    var showAuxAndStrays by rememberSaveable { mutableStateOf(false) }
    var chosenBuild by remember(selectedSessionId, selectedProjectId) { mutableStateOf<ParityChoice?>(null) }
    var resourceId by rememberSaveable { mutableStateOf("") }
    var resourceDomain by rememberSaveable { mutableStateOf("auto") }
    val parity = remember { McQuery<ParityReport>() }
    val resolution = remember { McQuery<ResourceResolution>() }
    val analysis = remember { McQuery<AnalysisReport>() }
    var operations by remember { mutableStateOf<List<MinecraftOperation>>(emptyList()) }

    var attachBanner by remember { mutableStateOf<String?>(null) }
    var actionNotice by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var linkPickerOpen by remember { mutableStateOf(false) }
    var removingLink by remember { mutableStateOf<LinkGrant?>(null) }
    var profileDialogOpen by remember { mutableStateOf(false) }

    suspend fun loadTarget() {
        loadingTarget = true
        targetError = null
        try {
            status = runCatching { repository.mcStatus() }.getOrNull()
            if (session != null || project != null) {
                val detected = repository.mcDetect(
                    sessionId = session?.id,
                    projectId = project?.id,
                )
                identity = detected
                val foundLinks = repository.mcListLinks(
                    sessionId = session?.id,
                    projectId = project?.id,
                )
                links = foundLinks
                // The desktop keeps the choice; a phone without the owner's authority keeps its own for this visit.
                val kept = foundLinks.firstOrNull { it.selected } ?: foundLinks.firstOrNull { it.id == selectedLinkId }
                selectedLinkId = (kept ?: foundLinks.firstOrNull { it.status == "available" } ?: foundLinks.firstOrNull())?.id
            } else {
                identity = null
                links = emptyList()
                selectedLinkId = null
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (err: Exception) {
            targetError = err.message ?: strings.getString(R.string.mc_inspect_failed)
        } finally {
            loadingTarget = false
        }
    }

    LaunchedEffect(selectedSessionId, selectedProjectId, refreshNonce, state.connection) {
        loadTarget()
    }
    LaunchedEffect(state.connection) {
        operations = if (state.supports("mc.catalog") && state.supports("mc.run")) runCatching { repository.mcCatalog() }.getOrDefault(emptyList()).filter { !it.core } else emptyList()
    }
    LaunchedEffect(selectedSessionId, selectedProjectId) {
        for (query in listOf(parity, resolution, analysis)) { query.stop(repository::mcCancel); query.clear() }
    }

    val activeLink = links.firstOrNull { it.id == selectedLinkId }
    // Everything an answer depends on. A changed link, permission, choice or input makes the shown answer an earlier one.
    fun linkState(link: LinkGrant?) = link?.let { listOf(it.id, it.revision, it.status, it.policy, it.updated).joinToString("/") }.orEmpty()
    val place = "$selectedSessionId|$selectedProjectId"
    val resource = resourceId.trim()
    val paritySubject by rememberUpdatedState(listOf(place, linkState(activeLink), chosenBuild).joinToString("|"))
    val resourceSubject by rememberUpdatedState(listOf(place, linkState(activeLink), resource, resourceDomain).joinToString("|"))
    val linksState by rememberUpdatedState(place + "|" + links.joinToString(";", transform = ::linkState))
    fun analysisSubject(name: String, args: JsonObject) = "$linksState|$name|$args"

    fun checkParity(choice: ParityChoice?) {
        val link = activeLink ?: return
        chosenBuild = choice
        scope.launch {
            parity.run({ paritySubject }, repository::mcCancel) { id ->
                if (state.supports("mc.run")) WireCodec.json.decodeFromJsonElement(ParityReport.serializer(), repository.mcRun("mc_check_parity", buildJsonObject {
                    put("linkId", link.id)
                    choice?.let { put("modId", it.modId); if (it.loader != "unknown") put("loader", it.loader); if (it.module.isNotEmpty()) put("module", it.module) }
                }, id, session?.id, project?.id))
                else repository.mcCheckParity(sessionId = session?.id, projectId = project?.id, linkId = link.id, modId = choice?.modId)
            }
        }
    }
    fun resolveResource() {
        val link = activeLink; val domain = resourceDomain.takeUnless { it == "auto" }
        if (resource.isEmpty()) return
        scope.launch {
            resolution.run({ resourceSubject }, repository::mcCancel) { id ->
                if (state.supports("mc.run")) WireCodec.json.decodeFromJsonElement(ResourceResolution.serializer(), repository.mcRun("mc_resolve_resource", buildJsonObject {
                    put("resourceId", resource); link?.let { put("linkId", it.id) }; domain?.let { put("domain", it) }
                }, id, session?.id, project?.id))
                else repository.mcResolveResource(resourceId = resource, sessionId = session?.id, projectId = project?.id, linkId = link?.id, domain = domain)
            }
        }
    }
    /** The desktop keeps the report; the next message carries its id, which the desktop authorizes again when it is sent. */
    fun attach(reportId: String?, label: String, findings: List<String> = emptyList()) {
        val target = session ?: return
        if (reportId == null) return
        scope.launch {
            actionError = null; attachBanner = null
            ownerCall { repository.mcAttach(target.id, reportId, findings) }.onSuccess { kept ->
                val refused = ComposerReferences.add(target.id, label, kept.ref)
                if (refused != null) actionError = strings.getString(refused)
                else { attachBanner = strings.getString(R.string.mc_attached, target.title); actionError = kept.problem.ifEmpty { null } }
            }.onFailure { actionError = it.message }
        }
    }
    val canAttach = session?.mode == "managed" && state.supports("mc.evidence.attach")
    val pin: (suspend (String, String, Boolean) -> Unit)? = if (state.supports("mc.pin")) { report, fingerprint, pinned -> repository.mcPin(report, fingerprint, pinned, session?.id, project?.id) } else null
    suspend fun page(report: String, field: String, offset: Int) = repository.mcPage(report, field, offset, session?.id, project?.id)

    if (linkPickerOpen && state.owner) {
        MinecraftLinkPicker(
            repository = repository,
            startPath = session?.project ?: project?.path,
            onDismiss = { linkPickerOpen = false },
            sessionId = session?.id,
            defaults = state.supports("mc.links.defaults"),
            onChoose = { targetPath, label, sharing ->
                linkPickerOpen = false
                val sourceCwd = identity?.rootPath ?: session?.project ?: project?.path
                if (sourceCwd.isNullOrBlank()) {
                    actionError = strings.getString(R.string.mc_choose_target)
                    return@MinecraftLinkPicker
                }
                scope.launch {
                    actionError = null
                    actionNotice = null
                    ownerCall {
                        signed(
                            activity,
                            repository,
                            "owner.mc.links.add",
                            buildJsonObject {
                                put("sourceCwd", sourceCwd)
                                put("targetPath", targetPath)
                                if (label.isNotBlank()) put("label", label.trim())
                                put("policy", policyJson(sharing))
                            },
                            strings.getString(R.string.mc_link_review, targetPath.substringAfterLast('/')),
                        )
                    }.onSuccess {
                        actionNotice = strings.getString(R.string.mc_linked, targetPath.substringAfterLast('/'))
                        refreshNonce++
                    }.onFailure { actionError = it.message }
                }
            },
        )
        return
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(PALLayout.gutter),
        verticalArrangement = Arrangement.spacedBy(PALLayout.groupGap),
    ) {
        // Header + Target Selector
        item(key = "mc-header") {
            Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
                ) {
                    Icon(
                        painterResource(R.drawable.ic_minecraft),
                        contentDescription = null,
                        tint = palette.accentText,
                        modifier = Modifier.size(22.dp),
                    )
                    Text(
                        text = stringResource(R.string.mc_workspace_title),
                        style = MaterialTheme.typography.titleLarge,
                        modifier = Modifier.weight(1f).semantics { heading() },
                    )
                    IconButton(onClick = { refreshNonce++ }) {
                        Icon(Icons.Default.Refresh, contentDescription = stringResource(R.string.mc_refresh))
                    }
                }
                Text(
                    text = stringResource(R.string.mc_offline_guarantee),
                    style = MaterialTheme.typography.bodySmall,
                    color = palette.muted,
                )
                if (status?.enabled == false) {
                    PmcCard(
                        containerColor = palette.warningSurface,
                        borderColor = palette.warningBorder,
                        contentPadding = PALLayout.groupGap,
                    ) {
                        Text(
                            text = stringResource(R.string.mc_disabled_banner),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (palette.isLight || palette.isOriginal) palette.amber else palette.text,
                        )
                    }
                }
                TargetPickerRow(
                    sessions = activeSessions,
                    selectedSession = session,
                    projects = state.projects,
                    selectedProject = project,
                    onSelectSession = { selectedSessionId = it },
                    onSelectProject = { selectedSessionId = ""; selectedProjectId = it },
                    onOpenChat = session?.let { target -> { openConversation(target.id) } },
                )
                if (loadingTarget) LinearProgressIndicator(Modifier.fillMaxWidth())
                targetError?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
                actionError?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
                actionNotice?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = palette.success)
                }
                attachBanner?.let { banner ->
                    PmcCard(
                        containerColor = palette.selected,
                        borderColor = palette.accent,
                        contentPadding = PALLayout.groupGap,
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
                        ) {
                            Text(banner, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                            if (session != null) {
                                TextButton({ openConversation(session.id) }) {
                                    Text(stringResource(R.string.mc_open_in_chat))
                                }
                            }
                            IconButton({ attachBanner = null }) {
                                Icon(Icons.Default.Close, contentDescription = stringResource(R.string.action_close))
                            }
                        }
                    }
                }
            }
        }

        if (session == null && project == null) {
            item(key = "mc-empty") {
                PmcCard {
                    Text(stringResource(R.string.mc_choose_target), style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(PALLayout.tight))
                    Text(
                        stringResource(R.string.mc_choose_target_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.muted,
                    )
                }
            }
            return@LazyColumn
        }

        // Card 1: Target Identity
        item(key = "mc-identity") {
            TargetIdentityCard(identity = identity, loading = loadingTarget)
        }

        // Card 2: Linked Packs & Instances
        item(key = "mc-links") {
            LinkedPacksCard(
                links = links,
                selectedLinkId = selectedLinkId,
                isOwner = state.owner && state.supports("owner.mc.links.add"),
                onSelect = { id ->
                    selectedLinkId = id
                    if (state.owner && state.supports("owner.mc.links.select")) scope.launch {
                        ownerCall { repository.mutate("owner.mc.links.select", buildJsonObject { put("id", id) }) }.onFailure { actionError = it.message }
                    }
                },
                onAdd = { linkPickerOpen = true },
                onShare = { link, sharing ->
                    scope.launch {
                        actionError = null
                        actionNotice = null
                        ownerCall {
                            signed(activity, repository, "owner.mc.links.setPolicy", buildJsonObject { put("id", link.id); put("policy", policyJson(sharing)) }, strings.getString(R.string.mc_sharing_review, link.name))
                        }.onSuccess { actionNotice = strings.getString(R.string.mc_sharing_changed, link.name); refreshNonce++ }.onFailure { actionError = it.message }
                    }
                },
                onRemove = { removingLink = it },
            )
        }

        // Card 3: Mod ↔ Instance Build Parity
        item(key = "mc-parity") {
            ParityCard(
                identity = identity,
                activeLink = activeLink,
                query = parity,
                current = parity.current(paritySubject),
                showAuxAndStrays = showAuxAndStrays,
                onToggleAux = { showAuxAndStrays = !showAuxAndStrays },
                canAttach = canAttach,
                onCheck = { checkParity(chosenBuild) },
                onChoose = ::checkParity,
                onStop = { scope.launch { parity.stop(repository::mcCancel) } },
                onAttach = { report -> attach(report.reportId, strings.getString(R.string.mc_evidence_parity, report.modId ?: activeLink?.name.orEmpty())) },
                loadPage = ::page,
            )
        }

        // Card 4: Effective Resource & Data Layer Resolver
        item(key = "mc-resolver") {
            ResourceResolverCard(
                resourceId = resourceId,
                onResourceIdChange = { resourceId = it },
                domain = resourceDomain,
                onDomainChange = { resourceDomain = it },
                activeLink = activeLink,
                query = resolution,
                current = resolution.current(resourceSubject),
                canAttach = canAttach,
                onResolve = ::resolveResource,
                onStop = { scope.launch { resolution.stop(repository::mcCancel) } },
                onAttach = { resolved -> attach(resolved.reportId, resolved.resourceId) },
                loadPage = ::page,
            )
        }

        // Every other operation of the desktop's catalog, with a form built from its own input schema
        if (operations.isNotEmpty()) item(key = "mc-analyses") {
            AnalysesCard(
                operations = operations, links = links, selectedLinkId = selectedLinkId, query = analysis, subject = ::analysisSubject, canAttach = canAttach,
                onRun = { name, args -> scope.launch {
                    analysis.run({ analysisSubject(name, args) }, repository::mcCancel) { id -> WireCodec.json.decodeFromJsonElement(AnalysisReport.serializer(), repository.mcRun(name, args, id, session?.id, project?.id)) }
                } },
                onStop = { scope.launch { analysis.stop(repository::mcCancel) } },
                onAttach = { name, findings -> attach(analysis.value?.reportId, operations.firstOrNull { it.name == name }?.title ?: name, findings) },
                loadPage = ::page, pin = pin,
            )
        }

        // Card 5: Index & Modding Profile (Owner maintenance)
        if (status != null) {
            item(key = "mc-index-profile") {
                IndexAndProfileCard(
                    status = status!!,
                    isOwner = state.owner && state.supports("owner.mc.invalidate"),
                    onPurge = {
                        scope.launch {
                            actionError = null
                            actionNotice = null
                            ownerCall { repository.mcInvalidateCache() }
                                .onSuccess {
                                    actionNotice = strings.getString(R.string.mc_index_purged)
                                    refreshNonce++
                                }.onFailure { actionError = it.message }
                        }
                    },
                    onEditProfile = { profileDialogOpen = true },
                )
            }
        }
    }

    // Confirm link removal dialog
    removingLink?.let { link ->
        val display = link.name
        AlertDialog(
            onDismissRequest = { removingLink = null },
            title = { Text("${stringResource(R.string.mc_link_remove)} $display?") },
            text = { Text(stringResource(R.string.mc_link_remove_confirm)) },
            confirmButton = {
                Button(
                    onClick = {
                        removingLink = null
                        scope.launch {
                            actionError = null
                            actionNotice = null
                            ownerCall {
                                signed(
                                    activity,
                                    repository,
                                    "owner.mc.links.remove",
                                    buildJsonObject { put("id", link.id) },
                                    strings.getString(R.string.mc_link_remove) + " " + display,
                                )
                            }.onSuccess {
                                actionNotice = strings.getString(R.string.mc_link_removed, display)
                                refreshNonce++
                            }.onFailure { actionError = it.message }
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                ) { Text(stringResource(R.string.action_remove)) }
            },
            dismissButton = {
                TextButton({ removingLink = null }) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }

    if (profileDialogOpen && state.owner) {
        MinecraftProfileDialog(
            repository = repository,
            activity = activity,
            onDismiss = { profileDialogOpen = false },
            onSaved = {
                profileDialogOpen = false
                actionNotice = strings.getString(R.string.mc_profile_saved)
            },
            patch = state.supports("owner.mc.profile.patch"),
        )
    }
}

@Composable
private fun TargetPickerRow(
    sessions: List<Session>,
    selectedSession: Session?,
    projects: List<dev.otectus.pmc.mobile.protocol.Project>,
    selectedProject: dev.otectus.pmc.mobile.protocol.Project?,
    onSelectSession: (String) -> Unit,
    onSelectProject: (String) -> Unit,
    onOpenChat: (() -> Unit)?,
) {
    var expanded by remember { mutableStateOf(false) }
    val palette = LocalPmcPalette.current
    val currentTitle = when {
        selectedSession != null -> buildString {
            if (selectedSession.minecraft) append("[MC] ")
            append(selectedSession.title)
            selectedSession.project?.substringAfterLast('/')?.takeIf { it.isNotBlank() }?.let { append(" · $it") }
        }
        selectedProject != null -> "${selectedProject.name}${selectedProject.path?.substringAfterLast('/')?.let { " · $it" }.orEmpty()}"
        else -> stringResource(R.string.mc_choose_target)
    }
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(PALLayout.small),
    ) {
        Box(Modifier.weight(1f)) {
            OutlinedButton(
                onClick = { expanded = true },
                modifier = Modifier.fillMaxWidth(),
                shape = MaterialTheme.shapes.small,
            ) {
                Text(currentTitle, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(Icons.Default.ArrowDropDown, null)
            }
            DropdownMenu(expanded, { expanded = false }) {
                sessions.take(50).forEach { s ->
                    DropdownMenuItem(
                        text = {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (s.minecraft) PmcBadge(stringResource(R.string.mc_badge))
                                Text(
                                    "${s.title}${s.project?.substringAfterLast('/')?.let { " · $it" }.orEmpty()}",
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        },
                        onClick = { expanded = false; onSelectSession(s.id) },
                        trailingIcon = if (s.id == selectedSession?.id) { { Icon(Icons.Default.Check, null) } } else null,
                    )
                }
                if (sessions.isNotEmpty() && projects.isNotEmpty()) HorizontalDivider()
                projects.take(30).forEach { p ->
                    DropdownMenuItem(
                        text = { Text("Project: ${p.name}", maxLines = 1, overflow = TextOverflow.Ellipsis, color = palette.muted) },
                        onClick = { expanded = false; onSelectProject(p.id) },
                        trailingIcon = if (selectedSession == null && p.id == selectedProject?.id) { { Icon(Icons.Default.Check, null) } } else null,
                    )
                }
            }
        }
        if (onOpenChat != null) {
            OutlinedButton(onClick = onOpenChat, shape = MaterialTheme.shapes.small) {
                Text(stringResource(R.string.mc_open_in_chat))
            }
        }
    }
}

@Composable
private fun TargetIdentityCard(identity: TargetIdentity?, loading: Boolean) {
    val palette = LocalPmcPalette.current
    PmcCard {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.mc_target_identity),
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.semantics { heading() },
            )
            identity?.let {
                PmcBadge(
                    text = formatKind(it.kind),
                    containerColor = if (it.kind == "general_folder") palette.badgeSurface else palette.selected,
                    contentColor = if (it.kind == "general_folder") palette.muted else palette.accentText,
                )
            }
        }
        Spacer(Modifier.height(PALLayout.small))
        when {
            identity == null && loading -> Text(stringResource(R.string.mc_inspecting), style = MaterialTheme.typography.bodySmall, color = palette.muted)
            identity == null -> Text(stringResource(R.string.mc_no_markers), style = MaterialTheme.typography.bodySmall, color = palette.muted)
            identity.kind == "general_folder" -> {
                Text(stringResource(R.string.mc_no_markers), style = MaterialTheme.typography.bodySmall, color = palette.muted)
                Spacer(Modifier.height(PALLayout.tight))
                Text(identity.rootPath, fontFamily = PmcMonoFont, style = MaterialTheme.typography.bodySmall, color = palette.faint)
            }
            else -> {
                SelectionContainer {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        identity.displayName?.takeIf { it.isNotBlank() }?.let { name ->
                            val ver = identity.version?.takeIf { it.isNotBlank() }?.let { " v$it" }.orEmpty()
                            Text("$name$ver", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                        }
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (identity.loader != "unknown") {
                                val lv = identity.loaderVersion?.let { " $it" }.orEmpty()
                                PmcBadge("${identity.loader}$lv")
                            }
                            identity.mcVersion?.let { PmcBadge("MC $it") }
                            identity.javaVersion?.let { PmcBadge("Java $it") }
                            identity.packFormat?.let { PmcBadge("pack_format $it") }
                            PmcBadge(
                                text = "confidence: ${identity.confidence}",
                                containerColor = palette.badgeSurface,
                                contentColor = palette.muted,
                                borderColor = palette.line,
                            )
                        }
                        val allModIds = (listOfNotNull(identity.modId) + identity.modIds).distinct()
                        if (allModIds.isNotEmpty()) {
                            Text(
                                "Mod ID(s): ${allModIds.joinToString(", ")}",
                                fontFamily = PmcMonoFont,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        Text(identity.rootPath, fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = palette.faint)
                        if (identity.subprojects.isNotEmpty()) {
                            Spacer(Modifier.height(2.dp))
                            Text("Subprojects (${identity.subprojects.size})", style = MaterialTheme.typography.labelMedium, color = palette.muted)
                            identity.subprojects.forEach { sub ->
                                Text(
                                    "• ${sub.name} · ${sub.loader}${sub.mcVersion?.let { " (MC $it)" }.orEmpty()}",
                                    fontFamily = PmcMonoFont,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                        if (identity.optionalDeps.isNotEmpty()) {
                            Text(
                                "Optional deps: ${identity.optionalDeps.joinToString(", ")}",
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.muted,
                            )
                        }
                        if (identity.markers.isNotEmpty()) {
                            Text(
                                "Markers: ${identity.markers.joinToString(", ")}",
                                fontFamily = PmcMonoFont,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.faint,
                            )
                        }
                        identity.notes.forEach { note ->
                            Text("Note: $note", style = MaterialTheme.typography.bodySmall, color = palette.amber)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LinkedPacksCard(
    links: List<LinkGrant>,
    selectedLinkId: String?,
    isOwner: Boolean,
    onSelect: (String) -> Unit,
    onAdd: () -> Unit,
    onShare: (LinkGrant, LinkSharing) -> Unit,
    onRemove: (LinkGrant) -> Unit,
) {
    val palette = LocalPmcPalette.current
    PmcCard {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.mc_linked_packs),
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.semantics { heading() },
            )
            if (isOwner) {
                OutlinedButton(onClick = onAdd, shape = MaterialTheme.shapes.small) {
                    Icon(Icons.Default.Add, null, Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.mc_add_link))
                }
            }
        }
        Spacer(Modifier.height(PALLayout.small))
        if (links.isEmpty()) {
            Text(stringResource(R.string.mc_no_links), style = MaterialTheme.typography.bodySmall, color = palette.muted)
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                links.forEach { link ->
                    val active = link.id == selectedLinkId
                    val statusTone = when (link.status) {
                        "available" -> palette.success
                        "missing", "relink" -> palette.amber
                        "replaced" -> palette.danger
                        else -> palette.muted
                    }
                    Surface(
                        onClick = { onSelect(link.id) },
                        shape = MaterialTheme.shapes.small,
                        color = if (active) palette.selected else palette.surface,
                        border = BorderStroke(
                            if (active) 2.dp else 1.dp,
                            if (active) palette.accent else palette.line,
                        ),
                    ) {
                        Column(
                            Modifier.fillMaxWidth().padding(PALLayout.groupGap),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = link.name,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                PmcBadge(
                                    text = stringResource(linkStatus(link.status)),
                                    containerColor = palette.badgeSurface,
                                    contentColor = statusTone,
                                    borderColor = statusTone.copy(alpha = 0.6f),
                                )
                                PmcBadge(
                                    text = formatKind(link.targetKind),
                                    containerColor = palette.badgeSurface,
                                    contentColor = palette.muted,
                                    borderColor = palette.line,
                                )
                            }
                            Text(
                                text = link.targetPath,
                                fontFamily = PmcMonoFont,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.faint,
                            )
                            if (link.status == "relink") Text(stringResource(R.string.mc_link_relink_note), style = MaterialTheme.typography.bodySmall, color = palette.amber)
                            SharingChoice(LinkSharing.of(link.policy), isOwner) { if (it != LinkSharing.of(link.policy)) onShare(link, it) }
                            if (isOwner) TextButton({ onRemove(link) }) {
                                Icon(Icons.Default.Delete, null, Modifier.size(18.dp), tint = palette.danger)
                                Spacer(Modifier.width(4.dp))
                                Text(stringResource(R.string.mc_link_remove), color = palette.danger)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ParityCard(
    identity: TargetIdentity?,
    activeLink: LinkGrant?,
    query: McQuery<ParityReport>,
    current: Boolean,
    showAuxAndStrays: Boolean,
    onToggleAux: () -> Unit,
    canAttach: Boolean,
    onCheck: () -> Unit,
    onChoose: (ParityChoice?) -> Unit,
    onStop: () -> Unit,
    onAttach: (ParityReport) -> Unit,
    loadPage: suspend (String, String, Int) -> JsonObject,
) {
    val parity = query.value; val loading = query.busy; val error = query.error
    val palette = LocalPmcPalette.current
    PmcCard {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.mc_parity_title),
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            Button(
                onClick = if (loading) onStop else onCheck,
                enabled = loading || activeLink?.status == "available",
                shape = MaterialTheme.shapes.small,
            ) {
                Text(stringResource(if (loading) R.string.mc_stop else if (parity == null) R.string.mc_check_parity else R.string.mc_recheck_parity))
            }
        }
        Spacer(Modifier.height(PALLayout.small))
        if (activeLink == null) {
            Text(stringResource(R.string.mc_parity_needs_link), style = MaterialTheme.typography.bodySmall, color = palette.muted)
        } else {
            Text(
                stringResource(R.string.mc_against, activeLink.name) + identity?.modId?.let { " · $it" }.orEmpty(),
                style = MaterialTheme.typography.bodySmall,
                color = palette.muted,
            )
        }
        if (loading) {
            Spacer(Modifier.height(PALLayout.small))
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        error?.let {
            Spacer(Modifier.height(PALLayout.small))
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        parity?.let { report ->
            Spacer(Modifier.height(PALLayout.groupGap))
            if (!current && !loading) StaleNotice()
            val (bannerBg, bannerBorder, bannerFg) = verdictColors(report.verdict, palette)
            Surface(
                shape = MaterialTheme.shapes.small,
                color = bannerBg,
                border = BorderStroke(PALLayout.hairline, bannerBorder),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(parityVerdict(report.verdict)),
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Bold,
                            color = bannerFg,
                        )
                        report.gitBranch?.let { branch ->
                            PmcBadge(
                                text = if (report.gitDirty == true) "$branch · dirty" else branch,
                                containerColor = if (report.gitDirty == true) palette.warningSurface else palette.badgeSurface,
                                contentColor = if (report.gitDirty == true) palette.amber else palette.muted,
                                borderColor = if (report.gitDirty == true) palette.warningBorder else palette.line,
                            )
                        }
                    }
                    Text(report.summary, style = MaterialTheme.typography.bodySmall, color = palette.text)
                }
            }
            if (report.choices.isNotEmpty()) {
                Spacer(Modifier.height(PALLayout.small))
                Text(stringResource(R.string.mc_parity_choose), style = MaterialTheme.typography.labelMedium, color = palette.muted)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    report.choices.forEach { choice -> OutlinedButton({ onChoose(choice) }, enabled = !loading, shape = MaterialTheme.shapes.small) { Text(listOf(choice.modId, choice.loader, choice.module).filter { it.isNotEmpty() && it != "unknown" }.joinToString(" · ")) } }
                }
            }
            report.checks?.let { ParityCheckList(it) }
            if (report.gitDirty == true) {
                Spacer(Modifier.height(PALLayout.small))
                Text(stringResource(R.string.mc_parity_dirty_git), style = MaterialTheme.typography.bodySmall, color = palette.amber)
                if (report.gitDirtyFiles.isNotEmpty()) {
                    Text(
                        report.gitDirtyFiles.take(8).joinToString(", ") +
                            if (report.gitDirtyFiles.size > 8) " (+${report.gitDirtyFiles.size - 8} more)" else "",
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.faint,
                    )
                }
            }
            Spacer(Modifier.height(PALLayout.groupGap))
            ArtifactListSection(stringResource(R.string.mc_parity_built), report.builtArtifacts)
            Spacer(Modifier.height(PALLayout.small))
            ArtifactListSection(stringResource(R.string.mc_parity_installed), report.installedArtifacts)

            if (report.auxiliaryArtifacts.isNotEmpty() || report.strayModJars.isNotEmpty() || report.otherArtifacts.isNotEmpty()) {
                TextButton(onClick = onToggleAux) {
                    Text(
                        stringResource(if (showAuxAndStrays) R.string.mc_parity_hide_others else R.string.mc_parity_show_others, report.auxiliaryArtifacts.size + report.otherArtifacts.size, report.strayModJars.size),
                    )
                }
                if (showAuxAndStrays) {
                    if (report.auxiliaryArtifacts.isNotEmpty()) {
                        ArtifactListSection(stringResource(R.string.mc_parity_auxiliary), report.auxiliaryArtifacts)
                    }
                    if (report.otherArtifacts.isNotEmpty()) ArtifactListSection(stringResource(R.string.mc_parity_other), report.otherArtifacts)
                    if (report.strayModJars.isNotEmpty()) {
                        Spacer(Modifier.height(PALLayout.tight))
                        Text(stringResource(R.string.mc_parity_strays), style = MaterialTheme.typography.labelMedium, color = palette.amber)
                        report.strayModJars.forEach { stray ->
                            Text(
                                "• ${stray.fileName} (${stray.reason}) · ${stray.sha256.take(12)}",
                                fontFamily = PmcMonoFont,
                                style = MaterialTheme.typography.bodySmall,
                                color = palette.muted,
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(PALLayout.small))
            Text(
                "${stringResource(R.string.mc_parity_log)}: ${report.logCorrelation.status}",
                style = MaterialTheme.typography.labelMedium,
                color = palette.muted,
            )
            report.logCorrelation.evidence.take(5).forEach { line ->
                Text(line, fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = palette.faint)
            }
            if (report.optionalDependencies.isNotEmpty()) {
                Spacer(Modifier.height(PALLayout.small))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    report.optionalDependencies.forEach { dep ->
                        PmcBadge(
                            text = "${dep.modId}: ${dep.optionalStatus}",
                            containerColor = palette.badgeSurface,
                            contentColor = palette.muted,
                            borderColor = palette.line,
                        )
                    }
                }
            }
            report.notes.forEach { note ->
                Spacer(Modifier.height(4.dp))
                Text("Note: $note", style = MaterialTheme.typography.bodySmall, color = palette.muted)
            }
            OmittedEntries(report.reportId, report.omissions, loadPage)
            if (canAttach) {
                Spacer(Modifier.height(PALLayout.groupGap))
                OutlinedButton(onClick = { onAttach(report) }, enabled = current && report.reportId != null, shape = MaterialTheme.shapes.small) {
                    Text(stringResource(R.string.mc_attach_evidence))
                }
            }
        }
    }
}

/** Four separate answers: an installed file can match the build while the build no longer matches the source. */
@Composable
private fun ParityCheckList(checks: ParityChecks) {
    val palette = LocalPmcPalette.current
    Spacer(Modifier.height(PALLayout.small))
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        listOf(
            R.string.mc_check_installed to checks.installedMatchesBuild, R.string.mc_check_source to checks.buildMatchesSource,
            R.string.mc_check_tested to checks.testedHashMatches, R.string.mc_check_loaded to checks.launchLoaded,
        ).filter { (_, check) -> check.result != "not_applicable" }.forEach { (label, check) ->
            Column {
                Text(
                    stringResource(label) + ": " + stringResource(when (check.result) { "yes" -> R.string.mc_result_yes; "no" -> R.string.mc_result_no; else -> R.string.mc_result_unknown }),
                    style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium,
                    color = when (check.result) { "yes" -> palette.success; "no" -> palette.danger; else -> palette.amber },
                )
                if (check.reason.isNotEmpty()) Text(check.reason, style = MaterialTheme.typography.labelSmall, color = palette.muted)
            }
        }
    }
}

@Composable
private fun ArtifactListSection(title: String, artifacts: List<ParityArtifact>) {
    val palette = LocalPmcPalette.current
    Text("$title (${artifacts.size})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
    if (artifacts.isEmpty()) {
        Text(stringResource(R.string.mc_none_found), style = MaterialTheme.typography.bodySmall, color = palette.faint)
        return
    }
    SelectionContainer {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            artifacts.forEach { art ->
                Column(Modifier.padding(vertical = 2.dp)) {
                    Text(
                        "${art.fileName}${art.version?.let { " · v$it" }.orEmpty()}",
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                    )
                    Text(
                        "sha256:${art.sha256.take(16)} · ${byteSize(art.size)}" +
                            (art.modIds.takeIf { it.isNotEmpty() }?.let { " · ${it.joinToString(",")}" }.orEmpty()) +
                            (art.auxiliaryReason?.let { " · $it" }.orEmpty()),
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.faint,
                    )
                    (art.excluded ?: art.hashState?.takeIf { it != "fresh" }?.let { stringResource(R.string.mc_hash_not_fresh) })?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = palette.amber) }
                    if (art.staleSidecar == true) {
                        Text(
                            "${stringResource(R.string.mc_parity_stale_sidecar)} (expected ${art.sidecarExpectedSha256?.take(12).orEmpty()})",
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.danger,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ResourceResolverCard(
    resourceId: String,
    onResourceIdChange: (String) -> Unit,
    domain: String,
    onDomainChange: (String) -> Unit,
    activeLink: LinkGrant?,
    query: McQuery<ResourceResolution>,
    current: Boolean,
    canAttach: Boolean,
    onResolve: () -> Unit,
    onStop: () -> Unit,
    onAttach: (ResourceResolution) -> Unit,
    loadPage: suspend (String, String, Int) -> JsonObject,
) {
    val resolution = query.value; val loading = query.busy; val error = query.error
    val palette = LocalPmcPalette.current
    PmcCard {
        Text(
            text = stringResource(R.string.mc_resource_title),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        Spacer(Modifier.height(PALLayout.small))
        if (activeLink != null) {
            Text(
                stringResource(R.string.mc_against, activeLink.name),
                style = MaterialTheme.typography.bodySmall,
                color = palette.muted,
            )
            Spacer(Modifier.height(PALLayout.tight))
        }
        OutlinedTextField(
            value = resourceId,
            onValueChange = onResourceIdChange,
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            label = { Text(stringResource(R.string.mc_resource_id)) },
            placeholder = { Text(stringResource(R.string.mc_resource_hint), maxLines = 1, overflow = TextOverflow.Ellipsis) },
            trailingIcon = {
                IconButton(onClick = onResolve, enabled = !loading && resourceId.isNotBlank()) {
                    Icon(Icons.Default.Search, contentDescription = stringResource(R.string.mc_resource_resolve))
                }
            },
        )
        Spacer(Modifier.height(PALLayout.small))
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("auto" to "Auto", "data" to "data/", "assets" to "assets/").forEach { (id, label) ->
                    FilterChip(
                        selected = domain == id,
                        onClick = { onDomainChange(id) },
                        label = { Text(label) },
                    )
                }
            }
            Button(
                onClick = if (loading) onStop else onResolve,
                enabled = loading || resourceId.isNotBlank(),
                shape = MaterialTheme.shapes.small,
            ) {
                Text(stringResource(if (loading) R.string.mc_stop else R.string.mc_resource_resolve))
            }
        }
        if (loading) {
            Spacer(Modifier.height(PALLayout.small))
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        error?.let {
            Spacer(Modifier.height(PALLayout.small))
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        resolution?.let { res ->
            val verified = res.confidence.startsWith("verified")
            Spacer(Modifier.height(PALLayout.groupGap))
            if (!current && !loading) StaleNotice()
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                PmcBadge(res.domain)
                PmcBadge(res.semantics)
                PmcBadge("order: ${res.orderSource.replace('_', ' ')}")
                PmcBadge(
                    text = "confidence: ${res.confidence.replace('_', ' ')}",
                    containerColor = if (verified) palette.selected else palette.warningSurface,
                    contentColor = if (verified) palette.success else palette.amber,
                    borderColor = if (verified) palette.success.copy(alpha = 0.6f) else palette.warningBorder,
                )
            }
            Spacer(Modifier.height(PALLayout.small))
            Text(res.normalizedPath, fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = palette.faint)
            Spacer(Modifier.height(PALLayout.small))

            val winner = res.winner
            if (winner != null) {
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = palette.selected,
                    border = BorderStroke(PALLayout.hairline, palette.accent),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(PALLayout.groupGap), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.mc_resource_winner), style = MaterialTheme.typography.labelLarge, color = palette.accentText, fontWeight = FontWeight.Bold)
                        LayerRowText(winner)
                    }
                }
            } else if (res.mergedTagValues == null) {
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = palette.warningSurface,
                    border = BorderStroke(PALLayout.hairline, palette.warningBorder),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        stringResource(if (res.layers.isEmpty()) R.string.mc_resource_absent else R.string.mc_resource_no_winner),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.amber,
                        modifier = Modifier.padding(PALLayout.groupGap),
                    )
                }
            }

            if (res.layers.isNotEmpty()) {
                Spacer(Modifier.height(PALLayout.groupGap))
                Text("${stringResource(R.string.mc_resource_layers)} (${res.layers.size})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(4.dp))
                SelectionContainer {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        res.layers.forEachIndexed { idx, layer ->
                            Surface(
                                shape = MaterialTheme.shapes.extraSmall,
                                color = palette.surface,
                                border = BorderStroke(PALLayout.hairline, palette.line),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(8.dp)) {
                                    Text(listOfNotNull("#${idx + 1}", layer.sourceKind.replace('_', ' '), layer.state?.replace('_', ' ')).joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = palette.muted)
                                    LayerRowText(layer)
                                }
                            }
                        }
                    }
                }
            }

            res.mergedTagValues?.takeIf { it.isNotEmpty() }?.let { values ->
                Spacer(Modifier.height(PALLayout.groupGap))
                Text("${stringResource(R.string.mc_resource_merged_tags)} (${values.size})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                SelectionContainer {
                    Text(
                        values.joinToString("\n"),
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.text,
                    )
                }
            }

            if (res.programmaticHooks.isNotEmpty()) {
                Spacer(Modifier.height(PALLayout.groupGap))
                Text(stringResource(R.string.mc_resource_hooks), style = MaterialTheme.typography.labelLarge, color = palette.amber, fontWeight = FontWeight.SemiBold)
                res.programmaticHooks.sortedByDescending { it.relevant }.forEach { hook ->
                    Text(
                        "• [${hook.kind}] ${hook.file}:${hook.line}\n  ${hook.snippet}",
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (hook.relevant) palette.amber else palette.muted,
                    )
                }
            }

            res.packFormatWarnings.forEach { warn ->
                Spacer(Modifier.height(4.dp))
                Text("Pack format: $warn", style = MaterialTheme.typography.bodySmall, color = palette.amber)
            }
            res.runtimeCheckHint?.let { hint ->
                Spacer(Modifier.height(6.dp))
                Text("Runtime check: $hint", fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = palette.muted)
            }
            res.notes.forEach { note ->
                Spacer(Modifier.height(4.dp))
                Text("Note: $note", style = MaterialTheme.typography.bodySmall, color = palette.muted)
            }
            OmittedEntries(res.reportId, res.omissions, loadPage)
            if (canAttach) {
                Spacer(Modifier.height(PALLayout.groupGap))
                OutlinedButton(onClick = { onAttach(res) }, enabled = current && res.reportId != null, shape = MaterialTheme.shapes.small) {
                    Text(stringResource(R.string.mc_attach_evidence))
                }
            }
        }
    }
}

@Composable
private fun LayerRowText(layer: ResourceLayerEntry) {
    val palette = LocalPmcPalette.current
    Text(layer.sourceName, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
    Text(
        "sha256:${layer.sha256.take(14)} · ${byteSize(layer.size)}" +
            (layer.enabled?.takeIf { layer.state == null }?.let { if (it) " · enabled" else " · disabled" }.orEmpty()) +
            (if (layer.replace == true) " · replace=true" else "") +
            (layer.packFormat?.let { " · format $it" }.orEmpty()),
        fontFamily = PmcMonoFont,
        style = MaterialTheme.typography.labelSmall,
        color = palette.faint,
    )
    layer.basis?.takeIf(String::isNotEmpty)?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = palette.muted) }
    listOfNotNull(layer.problem, layer.syntaxNote).distinct().forEach { note ->
        Text(note, style = MaterialTheme.typography.labelSmall, color = palette.amber)
    }
}

@Composable
private fun IndexAndProfileCard(
    status: MinecraftStatus,
    isOwner: Boolean,
    onPurge: () -> Unit,
    onEditProfile: () -> Unit,
) {
    val palette = LocalPmcPalette.current
    PmcCard {
        Text(
            text = stringResource(R.string.mc_index_profile_title),
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        Spacer(Modifier.height(PALLayout.small))
        Text(
            "Worker: ${if (status.workerRunning) "active" else "idle"} · " +
                "Links: ${status.linkCount} · " +
                "Cached JARs: ${status.cachedJars} · " +
                "Index: ${byteSize(status.indexBytes)}" +
                (status.builds?.let { " · Builds: ${it.receipts}, ${byteSize(it.bytes)}" }.orEmpty()),
            style = MaterialTheme.typography.bodySmall,
            color = palette.muted,
        )
        if (isOwner) {
            Spacer(Modifier.height(PALLayout.groupGap))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                OutlinedButton(onClick = onPurge, shape = MaterialTheme.shapes.small) {
                    Text(stringResource(R.string.mc_invalidate_cache))
                }
                OutlinedButton(onClick = onEditProfile, shape = MaterialTheme.shapes.small) {
                    Text(stringResource(R.string.mc_edit_profile))
                }
            }
        }
    }
}

@Composable
private fun MinecraftLinkPicker(
    repository: PALRepository,
    startPath: String?,
    onDismiss: () -> Unit,
    sessionId: String?,
    defaults: Boolean,
    onChoose: (targetPath: String, label: String, sharing: LinkSharing) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var listing by remember { mutableStateOf<JsonObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var label by rememberSaveable { mutableStateOf("") }
    var sharing by rememberSaveable { mutableStateOf(LinkSharing.LOCAL) }
    var phones by remember { mutableStateOf("") }

    fun browse(path: String?) = scope.launch {
        ownerCall {
            repository.read("workbench.browse", buildJsonObject { path?.let { put("path", it) } }) as JsonObject
        }.onSuccess { listing = it; error = null }.onFailure { error = it.message }
    }
    LaunchedEffect(Unit) {
        browse(startPath)
        // The desktop proposes the narrowest place that still lets this conversation's own model read the pack.
        if (defaults) runCatching { repository.mcLinkDefaults(sessionId) }.getOrNull()?.let { sharing = LinkSharing.of(it.policy); phones = it.phones }
    }

    Column(Modifier.fillMaxSize().padding(PALLayout.gutter), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onDismiss) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.action_cancel)) }
            Text(stringResource(R.string.mc_link_title), style = MaterialTheme.typography.titleMedium)
        }
        val current = listing
        Text(
            current?.str("path") ?: stringResource(R.string.mc_loading_folders),
            fontFamily = PmcMonoFont,
            style = MaterialTheme.typography.bodySmall,
            color = LocalPmcPalette.current.muted,
        )
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
        Row(horizontalArrangement = Arrangement.spacedBy(PALLayout.small), verticalAlignment = Alignment.CenterVertically) {
            current?.str("parent")?.let { parent -> OutlinedButton({ browse(parent) }) { Text(stringResource(R.string.work_up)) } }
            OutlinedButton({ browse(current?.str("home")) }) { Text(stringResource(R.string.work_home)) }
        }
        OutlinedTextField(
            value = label,
            onValueChange = { label = it.take(80) },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            label = { Text(stringResource(R.string.mc_link_label)) },
        )
        SharingChoice(sharing) { sharing = it }
        if (phones.isNotEmpty()) Text(phones, style = MaterialTheme.typography.bodySmall, color = LocalPmcPalette.current.muted)
        Button(
            onClick = { current?.str("path")?.let { onChoose(it, label, sharing) } },
            enabled = current != null,
            modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target),
        ) { Text(stringResource(R.string.mc_link_folder)) }
        LazyColumn(Modifier.weight(1f)) {
            items(current?.list("items").orEmpty().filter { it.str("kind") == "folder" || it.str("kind") == "file" && isPackArchive(it.str("name").orEmpty()) }, key = { it.str("path").orEmpty() }) { item ->
                val folder = item.str("kind") == "folder"; val path = item.str("path").orEmpty()
                ListItem(
                    headlineContent = { Text(item.str("name").orEmpty()) },
                    supportingContent = if (folder) null else { { Text(stringResource(R.string.mc_link_archive)) } },
                    leadingContent = { Icon(if (folder) Icons.AutoMirrored.Filled.List else Icons.Default.Add, null) },
                    modifier = Modifier.clickable { if (folder) browse(path) else onChoose(path, label, sharing) },
                )
            }
        }
    }
}

@Composable
private fun MinecraftProfileDialog(repository: PALRepository, activity: FragmentActivity, patch: Boolean, onDismiss: () -> Unit, onSaved: () -> Unit) {
    val scope = rememberCoroutineScope(); val palette = LocalPmcPalette.current; val title = stringResource(R.string.mc_save_profile)
    var loaded by remember { mutableStateOf<MinecraftProfileResponse?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var saving by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    var recover by remember { mutableStateOf("previous") }
    var before by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var fields by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    LaunchedEffect(attempt) {
        error = null
        ownerCall { repository.mcProfileGet() }.onSuccess { res ->
            before = profileFields(res); fields = before; loaded = res; if (!res.previousAvailable) recover = "replace"
        }.onFailure { loaded = null; error = it.message }
    }
    // Only what was edited is sent, so a field this screen does not show is never written back from an old copy.
    val (changed, cleared) = profileChanges(before, fields)
    fun save(profile: MinecraftProfileResponse) {
        saving = true
        scope.launch {
            ownerCall {
                if (patch) signed(activity, repository, "owner.mc.profile.patch", buildJsonObject {
                    if (changed.isNotEmpty()) put("set", buildJsonObject { changed.forEach { (key, value) -> put(key, if (key == PROFILE_GUARD) JsonPrimitive(value == "true") else JsonPrimitive(value)) } })
                    if (cleared.isNotEmpty()) put("clear", JsonArray(cleared.map(::JsonPrimitive)))
                    put("expectedRevision", profile.revision.orEmpty())
                    if (profile.unreadable) put("recover", recover)
                }, title)
                else signed(activity, repository, "owner.mc.profile.save", buildJsonObject {
                    val kept = profile.profile?.let { WireCodec.json.encodeToJsonElement(dev.otectus.pmc.mobile.protocol.MinecraftProfile.serializer(), it) as JsonObject }.orEmpty().filterValues { it != kotlinx.serialization.json.JsonNull }
                    put("profile", JsonObject(kept - cleared.toSet() + changed.mapValues { (key, value) -> if (key == PROFILE_GUARD) JsonPrimitive(value == "true") else JsonPrimitive(value) } + ("schema" to JsonPrimitive(1))))
                }, title)
            }.onSuccess { onSaved() }.onFailure { error = it.message }
            saving = false
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.mc_edit_profile)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
                val profile = loaded
                if (profile == null && error == null) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error); TextButton({ attempt++ }) { Text(stringResource(R.string.mc_profile_reload)) } }
                if (profile != null) {
                    if (profile.path.isNotBlank()) Text(profile.path, fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = palette.faint)
                    profile.warning?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = palette.amber) }
                    if (profile.unreadable) ChoiceField(stringResource(R.string.mc_profile_recover), listOfNotNull(if (profile.previousAvailable) "previous" to stringResource(R.string.mc_profile_recover_previous) else null, "replace" to stringResource(R.string.mc_profile_recover_replace)), recover) { recover = it }
                    listOf("label" to R.string.mc_profile_label, "defaultMcVersion" to R.string.mc_profile_mc, "defaultPackRoot" to R.string.mc_profile_pack, "notes" to R.string.mc_profile_notes).forEach { (key, label) ->
                        OutlinedTextField(fields[key].orEmpty(), { fields = fields + (key to it) }, Modifier.fillMaxWidth(), singleLine = key != "notes", minLines = if (key == "notes") 2 else 1, maxLines = if (key == "notes") 4 else 1, label = { Text(stringResource(label)) })
                    }
                    ChoiceField(stringResource(R.string.mc_profile_loader), listOf("" to stringResource(R.string.mc_not_used)) + listOf("forge", "neoforge", "fabric", "quilt").map { it to it }, fields["defaultLoader"].orEmpty()) { fields = fields + ("defaultLoader" to it) }
                    LabeledCheck(stringResource(R.string.mc_profile_guard), fields[PROFILE_GUARD] == "true") { fields = fields + (PROFILE_GUARD to it.toString()) }
                }
            }
        },
        confirmButton = {
            val profile = loaded
            Button({ if (profile != null) save(profile) }, enabled = profile != null && !saving && (changed.isNotEmpty() || cleared.isNotEmpty() || profile.unreadable)) { Text(title) }
        },
        dismissButton = { TextButton(onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}
private const val PROFILE_GUARD = "thirdPartyReadOnlyGuard"
private fun profileFields(response: MinecraftProfileResponse): Map<String, String> = response.profile.let { profile ->
    mapOf(
        "label" to profile?.label, "defaultMcVersion" to profile?.defaultMcVersion, "defaultLoader" to profile?.defaultLoader, "defaultPackRoot" to profile?.defaultPackRoot,
        "notes" to profile?.notes, PROFILE_GUARD to (profile?.thirdPartyReadOnlyGuard != false).toString(),
    ).mapValues { it.value.orEmpty() }
}

private fun policyJson(sharing: LinkSharing) = buildJsonObject { put("remote", sharing.policy.remote); put("cloud", sharing.policy.cloud) }
private fun isPackArchive(name: String) = name.substringAfterLast('.').lowercase() in setOf("zip", "jar", "mrpack")
private fun linkStatus(status: String?): Int = when (status) {
    "available" -> R.string.mc_link_available
    "missing" -> R.string.mc_link_missing
    "replaced" -> R.string.mc_link_replaced
    "relink" -> R.string.mc_link_relink
    else -> R.string.mc_link_unknown
}
private fun parityVerdict(verdict: String): Int = when (verdict) {
    "exact_match" -> R.string.mc_verdict_exact
    "exact_match_renamed" -> R.string.mc_verdict_renamed
    "older_build_installed" -> R.string.mc_verdict_older
    "same_name_sha_mismatch" -> R.string.mc_verdict_differs
    "version_mismatch" -> R.string.mc_verdict_version
    "not_installed" -> R.string.mc_verdict_missing
    "duplicate_mod_id" -> R.string.mc_verdict_duplicate
    "unbuilt" -> R.string.mc_verdict_unbuilt
    "mismatch_and_unbuilt_source" -> R.string.mc_verdict_stale
    "selection_required" -> R.string.mc_verdict_choose
    else -> R.string.mc_verdict_unknown
}
private fun formatKind(kind: String): String = when (kind) {
    "mod_repo" -> "Mod Project"
    "modpack_instance" -> "MC Instance"
    "pack_archive" -> "Pack Archive"
    "resource_pack" -> "Resource Pack"
    "data_pack" -> "Data Pack"
    "general_folder" -> "General Folder"
    else -> kind
}

private fun verdictColors(verdict: String, palette: PmcPalette): Triple<Color, Color, Color> = when (verdict) {
    "exact_match", "exact_match_renamed" -> Triple(palette.selected, palette.success, palette.success)
    "unbuilt", "not_installed", "selection_required" -> Triple(palette.warningSurface, palette.warningBorder, palette.amber)
    else -> Triple(palette.dangerSurface, palette.dangerBorder, palette.danger)
}
