import QtQuick
import QtQuick.Layouts
import ".."

// Workbench pane for inspecting a Minecraft project and its linked packs on this computer, without a model.
ColumnLayout {
    id: pane
    objectName: "minecraftPane"
    property string sessionId: ""
    property var appHost: typeof App !== "undefined" ? App : null
    property var rpcEndpoint: null
    property string cwdOverride: ""

    readonly property var activeSession: appHost && appHost.session ? appHost.session : ({})
    readonly property string projectCwd: cwdOverride || activeSession.cwd || ""
    readonly property bool mcEnabled: !appHost || !appHost.state || !appHost.state.settings || !appHost.state.settings.minecraft || appHost.state.settings.minecraft.enabled !== false

    property var identity: null
    property var links: []
    property var catalog: []
    readonly property var parityReport: parity.report
    readonly property var resourceResult: resource.report
    property string selectedLinkId: ""
    property string statusMessage: ""
    property string errorMessage: ""
    property bool loadingIdentity: false
    property bool attaching: false
    /** The mod, loader and module to compare when a project builds more than one. */
    property var modChoice: null
    property string resourceText: ""
    property string resourceDomain: ""
    property string checkName: ""

    readonly property var selectedLink: links.find(link => link.id === selectedLinkId) || null
    /** Everything about the chosen target an answer rests on. */
    readonly property string targetKey: JSON.stringify([projectCwd, selectedLinkId, selectedLink ? selectedLink.revision || 0 : 0, selectedLink ? selectedLink.status || "" : ""])
    readonly property var checks: catalog.filter(tool => !tool.core)
    readonly property var check: checks.find(tool => tool.name === checkName) || checks[0] || null

    readonly property string projectName: identity && identity.kind !== "general_folder" && (identity.displayName || identity.modId) || projectCwd.split("/").pop()
    readonly property string packName: selectedLink ? selectedLink.label || selectedLink.targetPath.split("/").pop() : links.length > 1 ? qsTr("no pack chosen") : qsTr("no pack linked")
    /** Whether the list of analyses has arrived; a wish for one of them waits for it. */
    property bool catalogReady: false
    property string wantedCheck: ""

    spacing: Theme.space3

    RpcClient {
        id: rpc
        endpoint: pane.rpcEndpoint
        scope: pane.sessionId + ":" + pane.projectCwd
        // The old project's requests answer nobody any more.
        onScopeChanged: { parity.forget(); resource.forget(); analysis.forget(); pane.attaching = false }
    }
    MinecraftQuery { id: parity; client: rpc; cwd: pane.projectCwd; subject: pane.targetKey + JSON.stringify(pane.modChoice) }
    MinecraftQuery { id: resource; client: rpc; cwd: pane.projectCwd; subject: pane.targetKey + pane.resourceDomain + ":" + pane.resourceText.trim() }
    MinecraftQuery { id: analysis; client: rpc; cwd: pane.projectCwd; subject: pane.targetKey + (pane.check?.name || "") + JSON.stringify(form.arguments_()) }

    function problem(value) { return value && value.error ? String(value.error.message || value.error) : "" }
    function refreshAll() {
        errorMessage = ""
        statusMessage = ""
        parity.clear(); resource.clear(); analysis.clear()
        identity = null
        if (!mcEnabled || !projectCwd) { links = []; catalog = []; catalogReady = false; loadingIdentity = false; return }
        loadingIdentity = true
        rpc.call("mc.detect", { path: projectCwd }, value => {
            loadingIdentity = false
            errorMessage = problem(value) || errorMessage
            identity = problem(value) ? null : value || null
        })
        rpc.call("mc.catalog", {}, value => {
            catalog = Array.isArray(value) ? value : []; catalogReady = catalog.length > 0
            if (problem(value)) errorMessage = problem(value)
            if (wantedCheck) Qt.callLater(showCheck, wantedCheck)
        })
        refreshLinks()
    }

    function refreshLinks() {
        if (!projectCwd || !mcEnabled) { links = []; return }
        rpc.call("mc.link.list", { sourceCwd: projectCwd }, value => {
            if (problem(value)) { errorMessage = problem(value); links = []; return }
            links = Array.isArray(value) ? value : []
            // The broker remembers which target is meant. One link needs no choice; several wait for one.
            const chosen = links.find(link => link.selected) || (links.length === 1 ? links[0] : null)
            if (chosen) selectedLinkId = chosen.id
            else if (!links.some(link => link.id === selectedLinkId)) selectedLinkId = ""
        })
    }
    function selectLink(link) {
        if (selectedLinkId === link.id && link.selected) return
        rpc.call("mc.link.select", { id: link.id }, value => {
            if (problem(value)) errorMessage = problem(value)
            else { selectedLinkId = link.id; modChoice = null }
            refreshLinks()
        })
    }

    function addLink(targetPath, policy) {
        if (!projectCwd || !targetPath) return
        errorMessage = ""
        rpc.call("mc.link.add", { sourceCwd: projectCwd, targetPath: targetPath, policy: policy, sessionId: sessionId || undefined }, value => {
            if (problem(value)) { errorMessage = problem(value); return }
            statusMessage = qsTr("Linked read-only: %1").arg(value.label || targetPath)
            selectLink(value)
        })
    }
    /** Links whose runs are checked as they end, and what came out last. Another place may have changed them. */
    readonly property var watchedRuns: (appHost && appHost.state && appHost.state.minecraftRuns || []).filter(run => run.cwd === projectCwd || links.some(link => link.id === run.linkId))
    function runWatch(linkId) { return watchedRuns.find(run => run.linkId === linkId) || null }
    function checkRuns(link, on) {
        errorMessage = ""
        rpc.call("mc.link.checkRuns", { id: link.id, on: on }, value => { errorMessage = problem(value) })
    }
    function runText(run) {
        if (!run) return ""
        const state = run.state === "unavailable" ? qsTr("Not watching: %1").arg(run.reason) : run.state === "running" ? qsTr("The game is running. Its log is read when it stops.") : run.state === "checking" ? qsTr("Reading the run that just ended…") : run.last ? "" : qsTr("Waiting for the next run to end.")
        const last = !run.last ? "" : run.last.problem ? qsTr("The last run could not be checked: %1").arg(run.last.problem) : qsTr("Last run, checked %1: %2").arg(new Date(run.last.at).toLocaleTimeString(Qt.locale(), Locale.ShortFormat)).arg(run.last.summary)
        return [last, state].filter(Boolean).join("\n")
    }
    /** Puts the report of a run that was checked on its own where a diagnosis asked for here would be. */
    function showRun(run) {
        errorMessage = ""
        const cwd = projectCwd, show = () => rpc.call("mc.report", { reportId: run.last.reportId, cwd: cwd }, value => {
            if (problem(value)) { errorMessage = problem(value); return }
            // Whatever was typed for another diagnosis does not belong to this answer.
            checkName = ""; checkName = "mc_triage_run"
            Qt.callLater(() => { analysis.adopt(value); focusOn(runCheckButton) })
        })
        if (selectedLinkId === run.linkId) { show(); return }
        rpc.call("mc.link.select", { id: run.linkId }, value => {
            if (problem(value)) { errorMessage = problem(value); return }
            selectedLinkId = run.linkId; modChoice = null; refreshLinks(); show()
        })
    }
    function setLinkPolicy(link, policy) {
        errorMessage = ""
        rpc.call("mc.link.setPolicy", { id: link.id, policy: policy }, value => {
            errorMessage = problem(value)
            refreshLinks()
        })
    }
    function removeLink(linkId) {
        errorMessage = ""
        rpc.call("mc.link.remove", { id: linkId }, value => {
            if (problem(value)) errorMessage = problem(value)
            else statusMessage = qsTr("Removed the link. PAL no longer reads that target, and what it kept about it is being removed.")
            refreshLinks()
        })
    }

    function runParity(linkId, fresh) {
        if (!projectCwd) return
        errorMessage = ""
        const args = { modRoot: projectCwd }, id = linkId || selectedLinkId
        if (id) args.linkId = id
        if (modChoice) { if (modChoice.modId) args.modId = modChoice.modId; if (modChoice.loader && modChoice.loader !== "unknown") args.loader = modChoice.loader; if (modChoice.module) args.module = modChoice.module }
        parity.run("mc_check_parity", args, fresh)
    }
    function chooseMod(choice) { modChoice = choice; runParity("") }

    function runResolveResource(fresh) {
        const id = resourceText.trim()
        if (!id) return
        errorMessage = ""
        const args = { resourceId: id }
        if (resourceDomain) args.domain = resourceDomain
        if (selectedLinkId) args.linkId = selectedLinkId
        else args.targetRoot = projectCwd
        if (selectedLinkId && identity && identity.kind === "mod_repo") args.modRoot = projectCwd
        resource.run("mc_resolve_resource", args, fresh)
    }
    function runCheck(fresh) { if (check) analysis.run(check.name, form.arguments_(), fresh) }

    /** Adds a finished report to the next message by reference. The broker keeps it and checks it again when it is sent. */
    function attachEvidence(query, findings) {
        if (!sessionId || !query.current || attaching) return
        const owner = sessionId, asked = query.subject
        errorMessage = ""; statusMessage = ""; attaching = true
        rpc.call("mc.evidence.attach", Object.assign({ sessionId: owner, reportId: query.report.reportId }, findings && findings.length ? { findings: findings } : {}), value => {
            attaching = false
            if (problem(value)) { errorMessage = problem(value); return }
            if (query.subject !== asked) { errorMessage = qsTr("The target or question changed while the report was attached. Run it again."); return }
            const current = WorkbenchState.referencesFor(owner)
            if (current.length >= 8) { errorMessage = qsTr("A message can reference up to 8 items. Remove one first."); return }
            WorkbenchState.setReferences(owner, current.concat([value.ref]))
            if (!WorkbenchState.referencesFor(owner).some(ref => ref.id === value.ref.id)) { errorMessage = qsTr("The report could not be added to this message."); return }
            if (value.problem) errorMessage = qsTr("Added to your message, but it would be refused now: %1").arg(value.problem)
            else statusMessage = qsTr("Added “%1” to your next message.").arg(value.ref.label)
        })
    }

    function verdictColor(verdict) {
        if (verdict === "exact_match" || verdict === "exact_match_renamed") return Theme.success
        if (verdict === "unbuilt" || verdict === "not_installed" || verdict === "selection_required") return Theme.amber
        return Theme.danger
    }
    readonly property var verdictNames: ({
        exact_match: qsTr("Installed file is this build"), exact_match_renamed: qsTr("Installed file is this build under another name"), older_build_installed: qsTr("An older build is installed"),
        same_name_sha_mismatch: qsTr("Same file name, different contents"), version_mismatch: qsTr("A different version is installed"), not_installed: qsTr("Not installed"), duplicate_mod_id: qsTr("Installed more than once"),
        unbuilt: qsTr("No build to compare"), mismatch_and_unbuilt_source: qsTr("Different file installed, and the source changed since the build"), selection_required: qsTr("Choose which mod to compare")
    })
    function checkLine(label, value) { return label + ": " + (value.result === "yes" ? qsTr("yes") : value.result === "no" ? qsTr("no") : qsTr("unknown")) + (value.reason ? " — " + value.reason : "") }
    /** The first thing that stands between this answer and a clean one. */
    function firstBlocker(report) {
        if (!report) return ""
        const found = Object.values(report.checks || {}).find(item => item.result === "no")
        return found ? found.reason : (report.notes || [])[0] || ""
    }
    function layerLine(layer) {
        return (layer.orderIndex === null || layer.orderIndex === undefined ? "?" : layer.orderIndex) + "  " + layer.sourceName + " · " + layer.sourceKind.replace(/_/g, " ") + " · " + (layer.state || (layer.enabled ? "active" : "disabled"))
            + (layer.basis ? " · " + layer.basis : "") + (layer.problem ? " · " + layer.problem : "")
    }

    /** Takes an action another place asked for once, and moves the keyboard to its control. Nothing runs from it. */
    function takeAction() {
        const action = WorkbenchState.takeMinecraftAction(sessionId)
        if (!action) return
        if (!mcEnabled) { errorMessage = qsTr("Minecraft tools are off. Turn them on in Settings › Application."); return }
        if (!projectCwd) { errorMessage = qsTr("This conversation has no project folder to inspect."); return }
        if (action === "parity") {
            if (checkParityButton.enabled) { focusOn(checkParityButton); return }
            // The links may still be on their way; the button is what is wanted as soon as one is known.
            if (!links.length) { wantedParity = true; statusMessage = qsTr("Link the pack to compare with first.") }
            focusOn(linkAddButton)
        } else if (action === "resource") focusOn(resourceField)
        else if (action === "build" || action === "release") {
            const card = action === "build" ? buildCard : releaseCard
            if (loadingIdentity) { wantedCard = action; return }
            if (!card.visible) { errorMessage = qsTr("This project has no Gradle build to work with."); return }
            card.revealSection(); card.focusHeading()
        } else if (/^mc_/.test(action)) showCheck(action)
        else focusOn(linkAddButton)
    }
    property bool wantedParity: false
    property string wantedCard: ""
    onLoadingIdentityChanged: if (!loadingIdentity && wantedCard) { const card = wantedCard; wantedCard = ""; WorkbenchState.minecraftAction = { sessionId: sessionId, action: card } }
    onSelectedLinkIdChanged: if (wantedParity && selectedLinkId) { wantedParity = false; statusMessage = ""; Qt.callLater(() => focusOn(checkParityButton)) }
    function focusOn(item) { item.forceActiveFocus(Qt.ShortcutFocusReason) }
    /** Chooses an analysis and puts the keyboard on its first empty required input, or on Run. Waits for the list. */
    function showCheck(name) {
        if (!catalogReady) { wantedCheck = name; return }
        wantedCheck = ""
        if (!checks.some(tool => tool.name === name)) { errorMessage = qsTr("That analysis is not available in this version."); return }
        if (check?.name !== name) { analysis.clear(); checkName = name }
        Qt.callLater(() => focusOn(form.missing.length && form.fieldFor(form.missing[0]) || runCheckButton))
    }
    onVisibleChanged: if (visible) Qt.callLater(takeAction)
    Connections { target: WorkbenchState; function onMinecraftActionChanged() { if (pane.visible) Qt.callLater(pane.takeAction) } }

    onProjectCwdChanged: { selectedLinkId = ""; modChoice = null; wantedParity = false; wantedCard = ""; refreshAll() }
    onMcEnabledChanged: refreshAll()
    Component.onCompleted: { refreshAll(); Qt.callLater(takeAction) }
    Component.onDestruction: { parity.cancel(); resource.cancel(); analysis.cancel() }

    // Header row
    RowLayout {
        Layout.fillWidth: true
        spacing: Theme.space2
        CIcon { name: "setups"; color: Theme.accentText }
        CText {
            text: qsTr("Minecraft Workspace")
            font.pixelSize: Theme.section
            font.weight: Font.DemiBold
            Layout.fillWidth: true
        }
        CButton {
            objectName: "mcRefreshButton"
            iconName: "refresh"
            text: qsTr("Refresh")
            quiet: true
            implicitHeight: Theme.compactHeight
            enabled: pane.mcEnabled && !!pane.projectCwd
            onClicked: pane.refreshAll()
        }
    }

    MinecraftContext { objectName: "mcContext"; Layout.fillWidth: true; project: pane.projectName; module: pane.modChoice?.module || ""; pack: pane.packName; checkedAt: Math.max(parity.checkedAt, resource.checkedAt, analysis.checkedAt) }

    // Offline / zero-model guarantee banner (T-09, T-10)
    Rectangle {
        objectName: "mcOfflineBanner"
        Layout.fillWidth: true
        implicitHeight: offlineRow.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.badgeSurface
        border.color: Theme.line
        RowLayout {
            id: offlineRow
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space2
            CIcon { name: "shield"; color: Theme.accentText }
            CText {
                Layout.fillWidth: true
                text: pane.mcEnabled
                    ? qsTr("These checks read files on this computer. They use no model and no network. Only a build you review below runs Gradle, and nothing here starts the game.")
                    : qsTr("Minecraft tools are disabled in Settings › Application.")
                color: pane.mcEnabled ? Theme.accentText : Theme.amber
                font.pixelSize: Theme.caption
                wrapMode: Text.Wrap
            }
        }
    }

    CText {
        visible: !!pane.errorMessage
        objectName: "mcErrorText"
        text: pane.errorMessage
        color: Theme.danger
        font.pixelSize: Theme.caption
        wrapMode: Text.Wrap
        Layout.fillWidth: true
    }

    CText {
        visible: !!pane.statusMessage
        objectName: "mcStatusText"
        text: pane.statusMessage
        color: Theme.success
        font.pixelSize: Theme.caption
        wrapMode: Text.Wrap
        Layout.fillWidth: true
    }

    // 1. Target Identity Card
    Rectangle {
        visible: pane.mcEnabled
        objectName: "mcIdentityCard"
        Layout.fillWidth: true
        implicitHeight: identityCol.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.surface
        border.color: Theme.subtle
        ColumnLayout {
            id: identityCol
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space1
            CText {
                text: qsTr("Target Identity")
                font.pixelSize: Theme.body
                font.weight: Font.DemiBold
            }
            CText {
                visible: pane.loadingIdentity
                text: qsTr("Inspecting structural markers…")
                color: Theme.muted
                font.pixelSize: Theme.caption
            }
            CText {
                visible: !pane.loadingIdentity && !pane.identity
                text: pane.projectCwd ? qsTr("Not yet inspected.") : qsTr("Select a conversation with a project folder to inspect.")
                color: Theme.muted
                font.pixelSize: Theme.caption
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            CText {
                visible: !pane.loadingIdentity && !!pane.identity && pane.identity.kind === "general_folder"
                objectName: "mcNonMinecraftNotice"
                text: qsTr("General folder (no Minecraft structural markers found).")
                color: Theme.muted
                font.pixelSize: Theme.secondary
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            ColumnLayout {
                visible: !pane.loadingIdentity && !!pane.identity && pane.identity.kind !== "general_folder"
                Layout.fillWidth: true
                spacing: Theme.space1
                CText {
                    objectName: "mcIdentitySummary"
                    text: pane.identity
                        ? (pane.identity.displayName || pane.identity.modId || pane.identity.kind)
                          + " · " + pane.identity.kind
                          + " · " + pane.identity.loader
                          + (pane.identity.mcVersion ? " · MC " + pane.identity.mcVersion : "")
                          + (pane.identity.loaderVersion ? " (" + pane.identity.loaderVersion + ")" : "")
                        : ""
                    color: Theme.accentText
                    font.pixelSize: Theme.secondary
                    font.weight: Font.DemiBold
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.identity && (!!pane.identity.modId || !!pane.identity.version || pane.identity.javaVersion !== null || pane.identity.packFormat !== null)
                    text: pane.identity
                        ? [
                            pane.identity.modId ? "modId: " + pane.identity.modId : "",
                            pane.identity.version ? "version: " + pane.identity.version : "",
                            pane.identity.javaVersion ? "Java " + pane.identity.javaVersion : "",
                            pane.identity.packFormat !== null && pane.identity.packFormat !== undefined ? "pack_format: " + pane.identity.packFormat : ""
                          ].filter(Boolean).join(" · ")
                        : ""
                    color: Theme.muted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.identity && (pane.identity.markers || []).length > 0
                    text: pane.identity ? qsTr("Markers: %1").arg((pane.identity.markers || []).join(", ")) : ""
                    color: Theme.muted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
            }
        }
    }

    // 2. Scoped Read-Only Linked Packs Card
    Rectangle {
        visible: pane.mcEnabled
        objectName: "mcLinksCard"
        Layout.fillWidth: true
        implicitHeight: linksCol.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.surface
        border.color: Theme.subtle
        ColumnLayout {
            id: linksCol
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space2
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CText {
                    text: qsTr("Linked Packs (Read-Only)")
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                    Layout.fillWidth: true
                }
                CButton {
                    objectName: "mcLinkAddButton"
                    id: linkAddButton
                    text: qsTr("Link Pack…")
                    iconName: "plus"
                    quiet: true
                    implicitHeight: Theme.compactHeight
                    enabled: !!pane.projectCwd
                    onClicked: linkDialog.openFor(pane.sessionId, pane.rpcEndpoint)
                }
            }
            CText {
                visible: pane.links.length === 0
                text: qsTr("No read-only pack links yet. Link a CurseForge, Modrinth, or Prism instance to compare it with your build.")
                color: Theme.muted
                font.pixelSize: Theme.caption
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            CText {
                objectName: "mcChooseLink"
                visible: pane.links.length > 1 && !pane.selectedLinkId
                text: qsTr("Several targets are linked. Choose the one checks should use.")
                color: Theme.amber
                font.pixelSize: Theme.caption
            }
            Repeater {
                model: pane.links
                Rectangle {
                    required property var modelData
                    required property int index
                    objectName: "mcLinkRow_" + index
                    Layout.fillWidth: true
                    implicitHeight: linkRowCol.implicitHeight + Theme.space3
                    radius: Theme.radiusControl
                    color: pane.selectedLinkId === modelData.id ? Theme.surface : Theme.raised
                    border.width: pane.selectedLinkId === modelData.id ? Theme.frame : Theme.hairline
                    border.color: modelData.status === "replaced" ? Theme.dangerBorder : Theme.line
                    ColumnLayout {
                        id: linkRowCol
                        anchors.fill: parent
                        anchors.margins: Theme.space2
                        spacing: Theme.space1
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: Theme.space2
                            CText {
                                text: (modelData.label || modelData.targetPath) + (modelData.status === "missing" ? " · " + qsTr("missing") : modelData.status === "replaced" ? " · " + qsTr("replaced on disk, link it again") : modelData.status === "relink" ? " · " + qsTr("project moved, link it again") : "")
                                color: modelData.status === "available" ? Theme.text : Theme.danger
                                font.pixelSize: Theme.secondary
                                font.weight: Font.DemiBold
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            CButton {
                                objectName: "mcLinkUse_" + index
                                text: pane.selectedLinkId === modelData.id ? qsTr("In use") : qsTr("Use")
                                help: qsTr("Use %1 for checks in this project").arg(modelData.label || modelData.targetPath)
                                primary: pane.selectedLinkId === modelData.id
                                quiet: true
                                implicitHeight: Theme.compactHeight
                                enabled: modelData.status === "available"
                                onClicked: pane.selectLink(modelData)
                            }
                            CButton {
                                text: qsTr("Unlink")
                                danger: true
                                quiet: true
                                implicitHeight: Theme.compactHeight
                                onClicked: pane.removeLink(modelData.id)
                            }
                        }
                        CText {
                            text: modelData.targetPath
                            color: Theme.muted
                            font.pixelSize: Theme.caption
                            elide: Text.ElideMiddle
                            Layout.fillWidth: true
                        }
                        MinecraftSharing {
                            pickerName: "mcLinkSharing_" + index
                            Layout.fillWidth: true
                            policy: modelData.policy
                            onChosen: policy => pane.setLinkPolicy(modelData, policy)
                        }
                        CCheckBox {
                            objectName: "mcLinkCheckRuns_" + index
                            visible: modelData.targetKind === "modpack_instance"
                            text: qsTr("Read the log after each run and say what went wrong")
                            enabled: modelData.status === "available" || checked
                            checked: !!pane.runWatch(modelData.id)
                            Accessible.description: qsTr("While PAL is open. Only on this computer: nothing is attached to a conversation by itself.")
                            onClicked: { pane.checkRuns(modelData, checked); checked = Qt.binding(() => !!pane.runWatch(modelData.id)) }
                        }
                        CText {
                            objectName: "mcLinkRun_" + index
                            visible: text.length > 0
                            text: pane.runText(pane.runWatch(modelData.id))
                            color: Theme.muted; font.pixelSize: Theme.caption; wrapMode: Text.Wrap; Layout.fillWidth: true
                        }
                        CButton {
                            objectName: "mcLinkShowRun_" + index
                            visible: !!pane.runWatch(modelData.id)?.last?.reportId
                            text: qsTr("Show the last run"); quiet: true; implicitHeight: Theme.compactHeight
                            onClicked: pane.showRun(pane.runWatch(modelData.id))
                        }
                    }
                }
            }
        }
    }

    // 3. Cryptographic SHA-256 Build Parity Card
    Rectangle {
        visible: pane.mcEnabled
        objectName: "mcParityCard"
        Layout.fillWidth: true
        implicitHeight: parityCol.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.surface
        border.color: Theme.subtle
        ColumnLayout {
            id: parityCol
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space2
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CText {
                    text: qsTr("SHA-256 Build Parity")
                    font.pixelSize: Theme.body
                    font.weight: Font.DemiBold
                    Layout.fillWidth: true
                }
                CButton {
                    id: checkParityButton
                    objectName: "mcCheckParityButton"
                    text: parity.busy ? qsTr("Stop") : qsTr("Check Parity")
                    prominent: !parity.busy
                    implicitHeight: Theme.compactHeight
                    enabled: parity.busy || !!pane.projectCwd && !!pane.selectedLinkId
                    onClicked: parity.busy ? parity.cancel() : pane.runParity("")
                }
            }
            MinecraftContext { Layout.fillWidth: true; project: pane.projectName; module: pane.modChoice?.module || ""; pack: pane.packName; checkedAt: parity.checkedAt }
            CText { visible: !!parity.error; objectName: "mcParityError"; text: parity.error; color: Theme.danger; font.pixelSize: Theme.caption }
            CText { visible: !!pane.parityReport && !parity.current && !parity.busy && !parity.error; objectName: "mcParityStale"; text: qsTr("The target or choice changed since this answer. Check again to use it."); color: Theme.amber; font.pixelSize: Theme.caption }
            ColumnLayout {
                visible: !!pane.parityReport
                Layout.fillWidth: true
                spacing: Theme.space1
                CText {
                    objectName: "mcParityVerdict"
                    text: pane.parityReport ? (pane.verdictNames[pane.parityReport.verdict] || pane.parityReport.verdict) + " · " + pane.parityReport.summary : ""
                    color: pane.parityReport ? pane.verdictColor(pane.parityReport.verdict) : Theme.text
                    font.pixelSize: Theme.secondary
                    font.weight: Font.DemiBold
                }
                CText { visible: !!pane.parityReport; text: pane.parityReport ? qsTr("Compared with: %1").arg(pane.parityReport.packRoot) : ""; color: Theme.muted; font.pixelSize: Theme.caption }
                CText { objectName: "mcParityBlocker"; visible: text.length > 0 && !/^exact_match/.test(pane.parityReport?.verdict || ""); text: pane.firstBlocker(pane.parityReport); color: Theme.amber; font.pixelSize: Theme.caption }
                Repeater {
                    model: pane.parityReport?.verdict === "selection_required" ? pane.parityReport.choices || [] : []
                    CButton {
                        required property var modelData
                        required property int index
                        objectName: "mcModChoice_" + index
                        alignLeft: true; quiet: true; implicitHeight: Theme.compactHeight
                        text: modelData.modId + " · " + modelData.loader + (modelData.module ? " · " + modelData.module : "") + (modelData.fileName ? " · " + modelData.fileName : "")
                        onClicked: pane.chooseMod(modelData)
                    }
                }
                Repeater {
                    model: pane.parityReport?.checks ? [
                        pane.checkLine(qsTr("Installed file is the built file"), pane.parityReport.checks.installedMatchesBuild), pane.checkLine(qsTr("Build is from the current source"), pane.parityReport.checks.buildMatchesSource),
                        pane.checkLine(qsTr("Installed file is the tested file"), pane.parityReport.checks.testedHashMatches), pane.checkLine(qsTr("Newest launch loaded it"), pane.parityReport.checks.launchLoaded)] : []
                    CText { required property string modelData; text: modelData; color: Theme.text; font.pixelSize: Theme.caption }
                }
                CText {
                    visible: text.length > 0
                    text: (pane.parityReport?.strayModJars || []).length ? qsTr("Stray test or probe JARs in mods/: %1").arg(pane.parityReport.strayModJars.map(j => j.fileName).join(", ")) : ""
                    color: Theme.amber; font.pixelSize: Theme.caption
                }
                CButton {
                    id: parityDetails
                    property bool open: false
                    objectName: "mcParityDetails"
                    text: open ? qsTr("Hide files and evidence") : qsTr("Files and evidence"); quiet: true; implicitHeight: Theme.compactHeight
                    onClicked: open = !open
                }
                CText {
                    visible: parityDetails.open
                    text: [["builtArtifacts", qsTr("Built")], ["installedArtifacts", qsTr("Installed")], ["otherArtifacts", qsTr("Not compared")]].map(([key, label]) => (pane.parityReport?.[key] || []).map(file => label + ": " + file.fileName + "\n    SHA-256 " + file.sha256 + (file.hashState === "cached" ? " " + qsTr("(from the index)") : "") + (file.version ? "\n    " + qsTr("version %1").arg(file.version) : "") + (file.excluded ? "\n    " + file.excluded : "")).join("\n")).filter(Boolean).join("\n")
                    color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono; wrapMode: Text.WrapAnywhere
                }
                CText { visible: parityDetails.open && text.length > 0; text: (pane.parityReport?.logCorrelation?.evidence || []).join("\n"); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
                CText { visible: text.length > 0; text: (pane.parityReport?.notes || []).join("\n"); color: Theme.amber; font.pixelSize: Theme.caption }
                MinecraftChanges { objectName: "mcParityChanges"; Layout.fillWidth: true; query: parity }
                CButton {
                    objectName: "mcRescanParity"
                    visible: !!parity.report
                    text: qsTr("Read again"); help: qsTr("Reads every file again instead of using what the index remembers"); quiet: true; implicitHeight: Theme.compactHeight
                    enabled: !parity.busy
                    onClicked: pane.runParity("", true)
                }
                CButton {
                    objectName: "mcAttachParityButton"
                    text: qsTr("Attach to message")
                    quiet: true
                    implicitHeight: Theme.compactHeight
                    enabled: !!pane.sessionId && parity.current && !pane.attaching
                    onClicked: pane.attachEvidence(parity)
                }
            }
        }
    }

    // 4. Effective Resource & Data Layer Lookup Card
    Rectangle {
        visible: pane.mcEnabled
        objectName: "mcResourceCard"
        Layout.fillWidth: true
        implicitHeight: resourceCol.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.surface
        border.color: Theme.subtle
        ColumnLayout {
            id: resourceCol
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space2
            CText {
                text: qsTr("Effective Resource & Data Lookup")
                font.pixelSize: Theme.body
                font.weight: Font.DemiBold
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CField {
                    id: resourceField
                    objectName: "mcResourceInput"
                    Layout.fillWidth: true
                    placeholderText: qsTr("data/ns/loot_tables/... or #minecraft:blocks/...")
                    Accessible.name: qsTr("Minecraft resource identifier")
                    text: pane.resourceText
                    onTextChanged: pane.resourceText = text
                    onAccepted: pane.runResolveResource(false)
                }
                CButton {
                    objectName: "mcResolveResourceButton"
                    text: resource.busy ? qsTr("Stop") : qsTr("Resolve")
                    prominent: !resource.busy
                    implicitHeight: Theme.controlHeight
                    enabled: resource.busy || pane.resourceText.trim().length > 0 && !!pane.projectCwd && (pane.links.length < 2 || !!pane.selectedLinkId)
                    onClicked: resource.busy ? resource.cancel() : pane.runResolveResource(false)
                }
            }
            CComboBox {
                id: domainPicker
                objectName: "mcResourceDomain"
                Layout.fillWidth: true
                model: [qsTr("Assets or data, from the identifier"), qsTr("Assets (client)"), qsTr("Data (server)")]
                Accessible.name: qsTr("Resource domain")
                onActivated: index => pane.resourceDomain = ["", "assets", "data"][index]
            }
            MinecraftContext { Layout.fillWidth: true; project: pane.projectName; pack: pane.packName; checkedAt: resource.checkedAt }
            CText { visible: !!resource.error; objectName: "mcResourceError"; text: resource.error; color: Theme.danger; font.pixelSize: Theme.caption }
            CText { visible: !!pane.resourceResult && !resource.current && !resource.busy && !resource.error; objectName: "mcResourceStale"; text: qsTr("The target or question changed since this answer. Resolve again to use it."); color: Theme.amber; font.pixelSize: Theme.caption }
            ColumnLayout {
                visible: !!pane.resourceResult
                Layout.fillWidth: true
                spacing: Theme.space1
                CText {
                    objectName: "mcResourceSummary"
                    text: {
                        const result = pane.resourceResult
                        if (!result) return ""
                        const count = qsTr("%1 layers").arg((result.layers || []).length)
                        if (result.semantics === "merge") return qsTr("Merged from %1; order %2").arg(count).arg(result.orderSource === "unknown" ? qsTr("not established") : qsTr("known"))
                        return result.winner ? qsTr("Used: %1 (%2)").arg(result.winner.sourceName).arg(count) : qsTr("Which copy is used is not established (%1)").arg(count)
                    }
                    color: pane.resourceResult && pane.resourceResult.confidence === "verified_static" ? Theme.success : Theme.amber
                    font.pixelSize: Theme.secondary
                    font.weight: Font.DemiBold
                }
                CText { text: pane.resourceResult ? qsTr("%1 in %2").arg(pane.resourceResult.normalizedPath).arg(pane.resourceResult.targetRoot) : ""; color: Theme.muted; font.pixelSize: Theme.caption }
                CText {
                    objectName: "mcResourceLayers"
                    visible: text.length > 0
                    text: (pane.resourceResult?.layers || []).map(layer => pane.layerLine(layer)).join("\n")
                    color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono
                }
                CText {
                    visible: Array.isArray(pane.resourceResult?.mergedTagValues)
                    text: Array.isArray(pane.resourceResult?.mergedTagValues) ? qsTr("Merged values: %1").arg(pane.resourceResult.mergedTagValues.join(", ")) : ""
                    color: Theme.muted; font.pixelSize: Theme.caption
                }
                CText {
                    visible: text.length > 0
                    text: (pane.resourceResult?.keyConflicts || []).slice(0, 20).map(item => item.key + ": " + item.values.map(value => value.source + " “" + value.value + "”").join(", ")).join("\n")
                    color: Theme.muted; font.pixelSize: Theme.caption
                }
                CText {
                    objectName: "mcResourceHooks"
                    visible: text.length > 0
                    text: (pane.resourceResult?.programmaticHooks || []).filter(hook => hook.relevant !== false).map(hook => qsTr("Code may change this: %1 at %2:%3").arg(hook.kind).arg(hook.file).arg(hook.line)).join("\n")
                    color: Theme.amber; font.pixelSize: Theme.caption
                }
                CText { objectName: "mcResourceWarnings"; visible: text.length > 0; text: (pane.resourceResult?.packFormatWarnings || []).concat(pane.resourceResult?.notes || []).join("\n"); color: Theme.amber; font.pixelSize: Theme.caption }
                CText { visible: !!pane.resourceResult?.runtimeCheckHint; text: pane.resourceResult?.runtimeCheckHint || ""; color: Theme.amber; font.pixelSize: Theme.caption }
                MinecraftChanges { objectName: "mcResourceChanges"; Layout.fillWidth: true; query: resource }
                CButton {
                    objectName: "mcRescanResource"
                    visible: !!resource.report
                    text: qsTr("Read again"); help: qsTr("Reads every file again instead of using what the index remembers"); quiet: true; implicitHeight: Theme.compactHeight
                    enabled: !resource.busy
                    onClicked: pane.runResolveResource(true)
                }
                CButton {
                    objectName: "mcAttachResourceButton"
                    text: qsTr("Attach to message")
                    quiet: true
                    implicitHeight: Theme.compactHeight
                    enabled: !!pane.sessionId && resource.current && !pane.attaching
                    onClicked: pane.attachEvidence(resource)
                }
            }
        }
    }

    // 5. Every other analysis, described by the broker
    Rectangle {
        visible: pane.mcEnabled && pane.checks.length > 0
        objectName: "mcChecksCard"
        Layout.fillWidth: true
        implicitHeight: checksCol.implicitHeight + Theme.space4
        radius: Theme.radiusControl
        color: Theme.surface
        border.color: Theme.subtle
        ColumnLayout {
            id: checksCol
            anchors.fill: parent
            anchors.margins: Theme.space2
            spacing: Theme.space2
            CText { text: qsTr("Analyses"); font.pixelSize: Theme.body; font.weight: Font.DemiBold }
            CComboBox {
                objectName: "mcCheckPicker"
                Layout.fillWidth: true
                model: pane.checks.map(tool => tool.group + " · " + tool.title)
                currentIndex: Math.max(0, pane.checks.findIndex(tool => tool.name === pane.check?.name))
                Accessible.name: qsTr("Analysis")
                onActivated: index => { analysis.clear(); pane.checkName = pane.checks[index].name }
            }
            CText { text: pane.check?.description || ""; color: Theme.muted; font.pixelSize: Theme.caption }
            MinecraftForm { id: form; Layout.fillWidth: true; schema: pane.check?.input || ({}); links: pane.links; selectedLinkId: pane.selectedLinkId }
            MinecraftContext { objectName: "mcCheckContext"; Layout.fillWidth: true; project: pane.projectName; module: String(form.values.module || ""); pack: pane.packName; checkedAt: analysis.checkedAt }
            CButton {
                id: runCheckButton
                objectName: "mcRunCheckButton"
                text: analysis.busy ? qsTr("Stop") : qsTr("Run"); prominent: !analysis.busy
                implicitHeight: Theme.compactHeight
                enabled: analysis.busy || !!pane.check && !!pane.projectCwd && form.missing.length === 0
                onClicked: analysis.busy ? analysis.cancel() : pane.runCheck(false)
            }
            CText { visible: !!analysis.error; objectName: "mcCheckError"; text: analysis.error; color: Theme.danger; font.pixelSize: Theme.caption }
            CText { visible: !!analysis.report && !analysis.current && !analysis.busy && !analysis.error; objectName: "mcCheckStale"; text: qsTr("The target or inputs changed since this answer. Run it again to use it."); color: Theme.amber; font.pixelSize: Theme.caption }
            MinecraftChanges { objectName: "mcCheckChanges"; Layout.fillWidth: true; query: analysis }
            MinecraftReport { id: checkReport; objectName: "mcCheckReport"; Layout.fillWidth: true; visible: !!analysis.report; report: analysis.report; client: rpc; cwd: pane.projectCwd; selectable: !!pane.sessionId && analysis.current }
            CButton {
                objectName: "mcRescanCheck"
                visible: !!analysis.report
                text: qsTr("Read again"); help: qsTr("Reads every file again instead of using what the index remembers"); quiet: true; implicitHeight: Theme.compactHeight
                enabled: !analysis.busy
                onClicked: pane.runCheck(true)
            }
            CButton {
                objectName: "mcAttachCheckButton"
                visible: !!analysis.report
                text: checkReport.chosenList.length ? qsTr("Attach %1 chosen findings").arg(checkReport.chosenList.length) : qsTr("Attach to message"); quiet: true; implicitHeight: Theme.compactHeight
                enabled: !!pane.sessionId && analysis.current && !pane.attaching
                onClicked: pane.attachEvidence(analysis, checkReport.chosenList)
            }
        }
    }

    MinecraftContext { visible: buildCard.visible; Layout.fillWidth: true; project: pane.projectName; module: pane.identity?.kind === "multi_module" ? qsTr("every module") : ""; checkedAt: Math.max(buildCard.checkedAt, releaseCard.checkedAt) }
    // 6. Gradle runs on a copy, each one reviewed first
    MinecraftBuild { id: buildCard; visible: pane.mcEnabled && (pane.identity?.kind === "mod_repo" || pane.identity?.kind === "multi_module"); client: rpc; cwd: pane.projectCwd; sessionId: pane.sessionId; Layout.fillWidth: true }

    // 7. What a release would contain, and sending it
    MinecraftRelease { id: releaseCard; visible: pane.mcEnabled && (pane.identity?.kind === "mod_repo" || pane.identity?.kind === "multi_module"); client: rpc; cwd: pane.projectCwd; sessionId: pane.sessionId; Layout.fillWidth: true }

    // 8. The user's own defaults
    MinecraftProfileCard { visible: pane.mcEnabled; client: rpc; Layout.fillWidth: true }

    MinecraftLinkDialog {
        id: linkDialog
        appHost: pane.appHost
        onLinkSubmitted: (targetPath, policy) => pane.addLink(targetPath, policy)
        onClosed: linkAddButton.forceActiveFocus(Qt.PopupFocusReason)
    }
}
