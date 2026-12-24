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
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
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
import dev.otectus.pmc.mobile.protocol.LinkGrant
import dev.otectus.pmc.mobile.protocol.MinecraftEvidenceFencer
import dev.otectus.pmc.mobile.protocol.MinecraftProfile
import dev.otectus.pmc.mobile.protocol.MinecraftStatus
import dev.otectus.pmc.mobile.protocol.ParityArtifact
import dev.otectus.pmc.mobile.protocol.ParityReport
import dev.otectus.pmc.mobile.protocol.ResourceLayerEntry
import dev.otectus.pmc.mobile.protocol.ResourceResolution
import dev.otectus.pmc.mobile.protocol.Session
import dev.otectus.pmc.mobile.protocol.TargetIdentity
import dev.otectus.pmc.mobile.protocol.WireCodec
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * First-class offline deterministic Minecraft Workspace inspector for PMC Mobile.
 * Talks exclusively to PAL for MC's `minecraft.v1` broker RPCs:
 * - Target Identity (`mc.detect`)
 * - Read-only `(dev, ino)`-pinned Linked Packs (`mc.links.list` + `owner.mc.links.*`)
 * - Cryptographic SHA-256 Mod ↔ Instance Build Parity (`mc.parity`)
 * - Effective Resource & Data Layer Resolver (`mc.resolveResource`)
 * - Fenced `<pal_mc_evidence>` attachment into conversation drafts
 * - JAR Index & Modding Profile maintenance (`mc.status`, `owner.mc.invalidate`, `owner.mc.profile.*`)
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

    var parity by remember(selectedSessionId, selectedProjectId, selectedLinkId) { mutableStateOf<ParityReport?>(null) }
    var parityLoading by remember { mutableStateOf(false) }
    var parityError by remember { mutableStateOf<String?>(null) }
    var showAuxAndStrays by rememberSaveable { mutableStateOf(false) }

    var resourceId by rememberSaveable { mutableStateOf("") }
    var resourceDomain by rememberSaveable { mutableStateOf("auto") }
    var resolution by remember(selectedSessionId, selectedProjectId, selectedLinkId) { mutableStateOf<ResourceResolution?>(null) }
    var resolveLoading by remember { mutableStateOf(false) }
    var resolveError by remember { mutableStateOf<String?>(null) }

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
                if (selectedLinkId == null || foundLinks.none { it.id == selectedLinkId }) {
                    selectedLinkId = foundLinks.firstOrNull { it.status == "available" }?.id
                        ?: foundLinks.firstOrNull()?.id
                }
            } else {
                identity = null
                links = emptyList()
                selectedLinkId = null
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (err: Exception) {
            targetError = err.message ?: "Could not inspect Minecraft workspace."
        } finally {
            loadingTarget = false
        }
    }

    LaunchedEffect(selectedSessionId, selectedProjectId, refreshNonce, state.connection) {
        loadTarget()
    }

    fun attachEvidenceToSession(label: String, json: String) {
        val target = session ?: return
        val fenced = MinecraftEvidenceFencer.fence(label, json)
        val existing = state.drafts[target.id]?.text.orEmpty()
        val combined = if (existing.isBlank()) fenced else "$existing\n\n$fenced"
        repository.editDraft(target.id, combined)
        attachBanner = "$label attached to \"${target.title}\" draft."
    }

    if (linkPickerOpen && state.owner) {
        MinecraftLinkPicker(
            repository = repository,
            startPath = session?.project ?: project?.path,
            onDismiss = { linkPickerOpen = false },
            onChoose = { targetPath, label, allowCloud ->
                linkPickerOpen = false
                val sourceCwd = identity?.rootPath ?: session?.project ?: project?.path
                if (sourceCwd.isNullOrBlank()) {
                    actionError = "Select a session or project folder before linking a pack."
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
                                put("policy", buildJsonObject {
                                    put("remote", allowCloud)
                                    put("cloud", allowCloud)
                                })
                            },
                            "Link Minecraft pack ${targetPath.substringAfterLast('/')}",
                        )
                    }.onSuccess {
                        actionNotice = "Linked ${targetPath.substringAfterLast('/')} (read-only)."
                        refreshNonce++
                    }.onFailure { actionError = it.message }
                }
            },
        )
        return
    }

    val activeLink = links.firstOrNull { it.id == selectedLinkId }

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
                        "Open or create a Minecraft mod or modpack conversation on your desktop, or grant a project to inspect it here.",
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
                onSelect = { selectedLinkId = it },
                onAdd = { linkPickerOpen = true },
                onToggleCloud = { link, allowCloud ->
                    scope.launch {
                        actionError = null
                        actionNotice = null
                        ownerCall {
                            signed(
                                activity,
                                repository,
                                "owner.mc.links.setPolicy",
                                buildJsonObject {
                                    put("id", link.id)
                                    put("policy", buildJsonObject {
                                        put("remote", allowCloud)
                                        put("cloud", allowCloud)
                                    })
                                },
                                if (allowCloud) "Allow hosted providers for ${link.label.ifBlank { link.targetPath.substringAfterLast('/') }}"
                                else "Restrict ${link.label.ifBlank { link.targetPath.substringAfterLast('/') }} to local models",
                            )
                        }.onSuccess {
                            actionNotice = if (allowCloud) "Cloud/hosted access enabled for link." else "Link restricted to local models."
                            refreshNonce++
                        }.onFailure { actionError = it.message }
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
                parity = parity,
                loading = parityLoading,
                error = parityError,
                showAuxAndStrays = showAuxAndStrays,
                onToggleAux = { showAuxAndStrays = !showAuxAndStrays },
                canAttach = session != null,
                onCheck = {
                    val link = activeLink ?: return@ParityCard
                    scope.launch {
                        parityLoading = true
                        parityError = null
                        ownerCall {
                            repository.mcCheckParity(
                                sessionId = session?.id,
                                projectId = project?.id,
                                linkId = link.id,
                                modId = identity?.modId,
                            )
                        }.onSuccess { parity = it }
                            .onFailure { parityError = it.message ?: "Parity check failed." }
                        parityLoading = false
                    }
                },
                onAttach = { report ->
                    attachEvidenceToSession(
                        "Minecraft Build Parity (${report.verdict})",
                        WireCodec.json.encodeToString(ParityReport.serializer(), report),
                    )
                },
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
                resolution = resolution,
                loading = resolveLoading,
                error = resolveError,
                canAttach = session != null,
                onResolve = {
                    val cleaned = resourceId.trim()
                    if (cleaned.isEmpty()) return@ResourceResolverCard
                    scope.launch {
                        resolveLoading = true
                        resolveError = null
                        ownerCall {
                            repository.mcResolveResource(
                                resourceId = cleaned,
                                sessionId = session?.id,
                                projectId = project?.id,
                                linkId = activeLink?.id,
                                domain = resourceDomain.takeUnless { it == "auto" },
                            )
                        }.onSuccess { resolution = it }
                            .onFailure { resolveError = it.message ?: "Resource resolution failed." }
                        resolveLoading = false
                    }
                },
                onAttach = { resolved ->
                    attachEvidenceToSession(
                        "Minecraft Resource Resolution (${resolved.resourceId})",
                        WireCodec.json.encodeToString(ResourceResolution.serializer(), resolved),
                    )
                },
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
                                    actionNotice = "JAR metadata index purged on desktop."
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
        val display = link.label.ifBlank { link.targetPath.substringAfterLast('/') }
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
                                    "Remove Minecraft link $display",
                                )
                            }.onSuccess {
                                actionNotice = "Removed link $display."
                                parity = null
                                resolution = null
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
                actionNotice = "Modding profile saved on desktop."
            },
            onError = { actionError = it },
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
    onToggleCloud: (LinkGrant, Boolean) -> Unit,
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
                        "missing" -> palette.amber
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
                                    text = link.label.ifBlank { link.targetPath.substringAfterLast('/') },
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                PmcBadge(
                                    text = link.status ?: "pinned",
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
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = if (link.policy.cloud || link.policy.remote) {
                                        "Read-only · ${stringResource(R.string.mc_link_cloud_allowed)}"
                                    } else {
                                        "Read-only · ${stringResource(R.string.mc_link_local_only)}"
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = palette.muted,
                                    modifier = Modifier.weight(1f),
                                )
                                if (isOwner) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Switch(
                                            checked = link.policy.cloud || link.policy.remote,
                                            onCheckedChange = { onToggleCloud(link, it) },
                                        )
                                        IconButton(onClick = { onRemove(link) }) {
                                            Icon(
                                                Icons.Default.Delete,
                                                contentDescription = stringResource(R.string.mc_link_remove),
                                                tint = palette.danger,
                                            )
                                        }
                                    }
                                }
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
    parity: ParityReport?,
    loading: Boolean,
    error: String?,
    showAuxAndStrays: Boolean,
    onToggleAux: () -> Unit,
    canAttach: Boolean,
    onCheck: () -> Unit,
    onAttach: (ParityReport) -> Unit,
) {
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
                onClick = onCheck,
                enabled = !loading && activeLink != null && activeLink.status != "missing" && activeLink.status != "replaced",
                shape = MaterialTheme.shapes.small,
            ) {
                Text(stringResource(if (parity == null) R.string.mc_check_parity else R.string.mc_recheck_parity))
            }
        }
        Spacer(Modifier.height(PALLayout.small))
        if (activeLink == null) {
            Text(stringResource(R.string.mc_parity_needs_link), style = MaterialTheme.typography.bodySmall, color = palette.muted)
        } else {
            Text(
                "Target: ${activeLink.label.ifBlank { activeLink.targetPath.substringAfterLast('/') }}" +
                    (identity?.modId?.let { " · modId: $it" }.orEmpty()),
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
                            text = report.verdict.replace('_', ' ').uppercase(),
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

            if (report.auxiliaryArtifacts.isNotEmpty() || report.strayModJars.isNotEmpty()) {
                TextButton(onClick = onToggleAux) {
                    Text(
                        "${if (showAuxAndStrays) "Hide" else "Show"} " +
                            "${stringResource(R.string.mc_parity_auxiliary)} (${report.auxiliaryArtifacts.size}) & " +
                            "${stringResource(R.string.mc_parity_strays)} (${report.strayModJars.size})",
                    )
                }
                if (showAuxAndStrays) {
                    if (report.auxiliaryArtifacts.isNotEmpty()) {
                        ArtifactListSection(stringResource(R.string.mc_parity_auxiliary), report.auxiliaryArtifacts)
                    }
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
            if (canAttach) {
                Spacer(Modifier.height(PALLayout.groupGap))
                OutlinedButton(onClick = { onAttach(report) }, shape = MaterialTheme.shapes.small) {
                    Text(stringResource(R.string.mc_attach_evidence))
                }
            }
        }
    }
}

@Composable
private fun ArtifactListSection(title: String, artifacts: List<ParityArtifact>) {
    val palette = LocalPmcPalette.current
    Text("$title (${artifacts.size})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
    if (artifacts.isEmpty()) {
        Text("None found.", style = MaterialTheme.typography.bodySmall, color = palette.faint)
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
    resolution: ResourceResolution?,
    loading: Boolean,
    error: String?,
    canAttach: Boolean,
    onResolve: () -> Unit,
    onAttach: (ResourceResolution) -> Unit,
) {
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
                "Resolving against linked pack: ${activeLink.label.ifBlank { activeLink.targetPath.substringAfterLast('/') }}",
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
            label = { Text("Resource ID") },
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
                onClick = onResolve,
                enabled = !loading && resourceId.isNotBlank(),
                shape = MaterialTheme.shapes.small,
            ) {
                Text(stringResource(R.string.mc_resource_resolve))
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
            Spacer(Modifier.height(PALLayout.groupGap))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                PmcBadge(res.domain)
                PmcBadge(res.semantics)
                PmcBadge("order: ${res.orderSource}")
                PmcBadge(
                    text = "confidence: ${res.confidence}",
                    containerColor = if (res.confidence == "high") palette.selected else palette.warningSurface,
                    contentColor = if (res.confidence == "high") palette.success else palette.amber,
                    borderColor = if (res.confidence == "high") palette.success.copy(alpha = 0.6f) else palette.warningBorder,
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
            } else {
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = palette.warningSurface,
                    border = BorderStroke(PALLayout.hairline, palette.warningBorder),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        stringResource(R.string.mc_resource_no_winner),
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
                                    Text("#${idx + 1} · ${layer.sourceKind}", style = MaterialTheme.typography.labelSmall, color = palette.muted)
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
                res.programmaticHooks.forEach { hook ->
                    Text(
                        "• [${hook.kind}] ${hook.file}:${hook.line}\n  ${hook.snippet}",
                        fontFamily = PmcMonoFont,
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.amber,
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
            if (canAttach) {
                Spacer(Modifier.height(PALLayout.groupGap))
                OutlinedButton(onClick = { onAttach(res) }, shape = MaterialTheme.shapes.small) {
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
            (layer.enabled?.let { if (it) " · enabled" else " · disabled" }.orEmpty()) +
            (if (layer.replace == true) " · replace=true" else "") +
            (layer.packFormat?.let { " · format $it" }.orEmpty()),
        fontFamily = PmcMonoFont,
        style = MaterialTheme.typography.labelSmall,
        color = palette.faint,
    )
    layer.syntaxNote?.let { note ->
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
                "Index: ${byteSize(status.indexBytes)}",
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
    onChoose: (targetPath: String, label: String, allowCloud: Boolean) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var listing by remember { mutableStateOf<JsonObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var label by rememberSaveable { mutableStateOf("") }
    var allowCloud by rememberSaveable { mutableStateOf(false) }

    fun browse(path: String?) = scope.launch {
        ownerCall {
            repository.read("workbench.browse", buildJsonObject { path?.let { put("path", it) } }) as JsonObject
        }.onSuccess { listing = it; error = null }.onFailure { error = it.message }
    }
    LaunchedEffect(Unit) { browse(startPath) }

    Column(Modifier.fillMaxSize().padding(PALLayout.gutter), verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onDismiss) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.action_cancel)) }
            Text("Link Minecraft Pack or Instance (Read-Only)", style = MaterialTheme.typography.titleMedium)
        }
        val current = listing
        Text(
            current?.str("path") ?: "Loading desktop folders…",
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
            label = { Text("Label (optional)") },
        )
        LabeledCheck(stringResource(R.string.mc_link_cloud_allowed), allowCloud) { allowCloud = it }
        Button(
            onClick = { current?.str("path")?.let { onChoose(it, label, allowCloud) } },
            enabled = current != null,
            modifier = Modifier.fillMaxWidth().heightIn(min = PALLayout.target),
        ) { Text("Pin this folder (read-only)") }
        LazyColumn(Modifier.weight(1f)) {
            items(current?.list("items").orEmpty().filter { it.str("kind") == "folder" }, key = { it.str("path").orEmpty() }) { item ->
                ListItem(
                    headlineContent = { Text(item.str("name").orEmpty()) },
                    leadingContent = { Icon(Icons.AutoMirrored.Filled.List, null) },
                    modifier = Modifier.clickable { browse(item.str("path")) },
                )
            }
        }
    }
}

@Composable
private fun MinecraftProfileDialog(
    repository: PALRepository,
    activity: FragmentActivity,
    onDismiss: () -> Unit,
    onSaved: () -> Unit,
    onError: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var label by remember { mutableStateOf("") }
    var defaultMc by remember { mutableStateOf("") }
    var defaultLoader by remember { mutableStateOf("") }
    var defaultPack by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    var readOnlyGuard by remember { mutableStateOf(true) }
    var profilePath by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        ownerCall { repository.mcProfileGet() }.onSuccess { res ->
            profilePath = res.path
            val p = res.profile
            if (p != null) {
                label = p.label.orEmpty()
                defaultMc = p.defaultMcVersion.orEmpty()
                defaultLoader = p.defaultLoader.orEmpty()
                defaultPack = p.defaultPackRoot.orEmpty()
                notes = p.notes.orEmpty()
                readOnlyGuard = p.thirdPartyReadOnlyGuard != false
            }
        }.onFailure { onError(it.message ?: "Could not load modding profile.") }
        loading = false
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.mc_edit_profile)) },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(PALLayout.small),
            ) {
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (profilePath.isNotBlank()) {
                    Text(profilePath, fontFamily = PmcMonoFont, style = MaterialTheme.typography.labelSmall, color = LocalPmcPalette.current.faint)
                }
                OutlinedTextField(label, { label = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Profile label") })
                OutlinedTextField(defaultMc, { defaultMc = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Default MC version (e.g. 1.21.1)") })
                OutlinedTextField(defaultLoader, { defaultLoader = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Default loader (e.g. neoforge)") })
                OutlinedTextField(defaultPack, { defaultPack = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Default pack root path") })
                OutlinedTextField(notes, { notes = it }, Modifier.fillMaxWidth(), minLines = 2, maxLines = 4, label = { Text("Notes") })
                LabeledCheck("Keep third-party JARs read-only", readOnlyGuard) { readOnlyGuard = it }
            }
        },
        confirmButton = {
            Button(
                enabled = !loading && !saving,
                onClick = {
                    saving = true
                    scope.launch {
                        val profileObj = buildJsonObject {
                            put("schema", 1)
                            label.trim().takeIf { it.isNotEmpty() }?.let { put("label", it) }
                            defaultMc.trim().takeIf { it.isNotEmpty() }?.let { put("defaultMcVersion", it) }
                            defaultLoader.trim().takeIf { it.isNotEmpty() }?.let { put("defaultLoader", it) }
                            defaultPack.trim().takeIf { it.isNotEmpty() }?.let { put("defaultPackRoot", it) }
                            notes.trim().takeIf { it.isNotEmpty() }?.let { put("notes", it) }
                            put("thirdPartyReadOnlyGuard", readOnlyGuard)
                        }
                        ownerCall {
                            signed(
                                activity,
                                repository,
                                "owner.mc.profile.save",
                                buildJsonObject { put("profile", profileObj) },
                                "Save Minecraft modding profile",
                            )
                        }.onSuccess { onSaved() }
                            .onFailure { onError(it.message ?: "Could not save profile.") }
                        saving = false
                    }
                },
            ) { Text(stringResource(R.string.mc_save_profile)) }
        },
        dismissButton = { TextButton(onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

private fun formatKind(kind: String): String = when (kind) {
    "mod_project" -> "Mod Project"
    "modpack" -> "Modpack"
    "instance" -> "MC Instance"
    "resource_pack" -> "Resource Pack"
    "data_pack" -> "Data Pack"
    "general_folder" -> "General Folder"
    else -> kind
}

private fun verdictColors(verdict: String, palette: PmcPalette): Triple<Color, Color, Color> = when (verdict) {
    "exact_match", "exact_match_renamed" -> Triple(palette.selected, palette.success, palette.success)
    "unbuilt", "not_installed" -> Triple(palette.warningSurface, palette.warningBorder, palette.amber)
    else -> Triple(palette.dangerSurface, palette.dangerBorder, palette.danger)
}
