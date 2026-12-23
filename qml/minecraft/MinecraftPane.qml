import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import ".."

// Lazy-loaded Workbench pane for offline Minecraft workspace inspection, read-only LinkGrants,
// cryptographic SHA-256 build parity, and effective resource/data layer resolution.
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
    property var parityReport: null
    property var resourceResult: null
    property string selectedLinkId: ""
    property string statusMessage: ""
    property string errorMessage: ""
    property bool loadingIdentity: false
    property bool loadingParity: false
    property bool loadingResource: false

    spacing: Theme.space3

    RpcClient {
        id: rpc
        endpoint: pane.rpcEndpoint
        scope: pane.sessionId + ":" + pane.projectCwd
    }

    function refreshAll() {
        errorMessage = ""
        statusMessage = ""
        if (!mcEnabled) {
            identity = null
            links = []
            parityReport = null
            resourceResult = null
            return
        }
        if (!projectCwd) {
            identity = null
            links = []
            return
        }
        loadingIdentity = true
        rpc.call("mc.detect", { path: projectCwd }, value => {
            loadingIdentity = false
            if (value && value.error) {
                errorMessage = String(value.error)
                identity = null
            } else {
                identity = value || null
            }
        })
        refreshLinks()
    }

    function refreshLinks() {
        if (!projectCwd || !mcEnabled) { links = []; return }
        rpc.call("mc.link.list", { sourceCwd: projectCwd }, value => {
            if (value && value.error) {
                errorMessage = String(value.error)
                links = []
                return
            }
            links = Array.isArray(value) ? value : []
            if (links.length > 0 && !links.some(l => l.id === selectedLinkId)) {
                const avail = links.find(l => l.status === "available")
                selectedLinkId = avail ? avail.id : links[0].id
            } else if (links.length === 0) {
                selectedLinkId = ""
            }
        })
    }

    function addLink(targetPath, allowCloud) {
        if (!projectCwd || !targetPath) return
        errorMessage = ""
        rpc.call("mc.link.add", {
            sourceCwd: projectCwd,
            targetPath: targetPath,
            policy: { remote: allowCloud, cloud: allowCloud },
            sessionId: sessionId || undefined
        }, value => {
            if (value && value.error) {
                errorMessage = String(value.error)
                return
            }
            statusMessage = qsTr("Linked read-only: %1").arg(value.label || targetPath)
            selectedLinkId = value.id || ""
            refreshLinks()
        })
    }

    function toggleLinkCloud(link, allowCloud) {
        errorMessage = ""
        rpc.call("mc.link.setPolicy", {
            id: link.id,
            policy: { remote: allowCloud, cloud: allowCloud }
        }, value => {
            if (value && value.error) errorMessage = String(value.error)
            else refreshLinks()
        })
    }

    function removeLink(linkId) {
        errorMessage = ""
        rpc.call("mc.link.remove", { id: linkId }, value => {
            if (value && value.error) errorMessage = String(value.error)
            else {
                statusMessage = qsTr("Removed link and purged cached index entries.")
                refreshLinks()
            }
        })
    }

    function runParity(linkId) {
        if (!projectCwd) return
        const chosenId = linkId || selectedLinkId
        errorMessage = ""
        loadingParity = true
        const params = { modRoot: projectCwd }
        if (chosenId) params.linkId = chosenId
        rpc.call("mc.parity", params, value => {
            loadingParity = false
            if (value && value.error) {
                errorMessage = String(value.error)
                parityReport = null
            } else {
                parityReport = value || null
            }
        })
    }

    function runResolveResource() {
        const resId = resourceField.text.trim()
        if (!resId) return
        errorMessage = ""
        loadingResource = true
        const params = { resourceId: resId }
        if (selectedLinkId) params.linkId = selectedLinkId
        else if (projectCwd) params.targetRoot = projectCwd
        if (identity && identity.kind === "mod_repo" && projectCwd) params.modRoot = projectCwd
        rpc.call("mc.resolveResource", params, value => {
            loadingResource = false
            if (value && value.error) {
                errorMessage = String(value.error)
                resourceResult = null
            } else {
                resourceResult = value || null
            }
        })
    }

    function fenceEvidence(obj) {
        const safe = JSON.stringify(obj, null, 2).replace(/<\/pal_mc_evidence>/g, "<\\/pal_mc_evidence>")
        return "<pal_mc_evidence>\n" + safe + "\n</pal_mc_evidence>"
    }

    function attachEvidence(label, obj) {
        if (!sessionId || !obj) return
        WorkbenchState.insertIntoComposer(sessionId, label + "\n" + fenceEvidence(obj))
        statusMessage = qsTr("Inserted fenced evidence into chat composer.")
    }

    function verdictColor(verdict) {
        if (verdict === "exact_match" || verdict === "exact_match_renamed") return Theme.success
        if (verdict === "unbuilt" || verdict === "not_installed") return Theme.amber
        return Theme.danger
    }

    onProjectCwdChanged: refreshAll()
    onMcEnabledChanged: refreshAll()
    Component.onCompleted: refreshAll()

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
                    ? qsTr("Offline deterministic inspector — no AI model, network, or Gradle execution required.")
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
                    text: qsTr("Link Pack…")
                    iconName: "plus"
                    quiet: true
                    implicitHeight: Theme.compactHeight
                    enabled: !!pane.projectCwd
                    onClicked: linkDialog.openWithDefaults(pane.activeSession.provider || "", pane.activeSession.model || "")
                }
            }
            CText {
                visible: pane.links.length === 0
                text: qsTr("No read-only pack links yet. Link a CurseForge, Modrinth, or Prism instance to verify SHA-256 build parity.")
                color: Theme.muted
                font.pixelSize: Theme.caption
                wrapMode: Text.Wrap
                Layout.fillWidth: true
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
                                text: (modelData.label || modelData.targetPath) + " · " + (modelData.status || "available")
                                color: modelData.status === "available" ? Theme.text : Theme.danger
                                font.pixelSize: Theme.secondary
                                font.weight: Font.DemiBold
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            CButton {
                                text: qsTr("Parity")
                                quiet: true
                                implicitHeight: Theme.compactHeight
                                enabled: modelData.status === "available"
                                onClicked: {
                                    pane.selectedLinkId = modelData.id
                                    pane.runParity(modelData.id)
                                }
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
                        CCheckBox {
                            objectName: "mcLinkCloudToggle_" + index
                            text: qsTr("Allow hosted providers")
                            checked: !!(modelData.policy && modelData.policy.cloud)
                            onClicked: pane.toggleLinkCloud(modelData, checked)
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
                    objectName: "mcCheckParityButton"
                    text: pane.loadingParity ? qsTr("Checking…") : qsTr("Check Parity")
                    prominent: true
                    implicitHeight: Theme.compactHeight
                    enabled: !pane.loadingParity && !!pane.projectCwd && pane.links.length > 0
                    onClicked: pane.runParity("")
                }
            }
            ColumnLayout {
                visible: !!pane.parityReport
                Layout.fillWidth: true
                spacing: Theme.space1
                CText {
                    objectName: "mcParityVerdict"
                    text: pane.parityReport ? pane.parityReport.verdict + " · " + pane.parityReport.summary : ""
                    color: pane.parityReport ? pane.verdictColor(pane.parityReport.verdict) : Theme.text
                    font.pixelSize: Theme.secondary
                    font.weight: Font.DemiBold
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.parityReport && (pane.parityReport.builtArtifacts || []).length > 0
                    text: pane.parityReport && (pane.parityReport.builtArtifacts || []).length > 0
                        ? qsTr("Built: %1 (%2)").arg(pane.parityReport.builtArtifacts[0].fileName).arg(pane.parityReport.builtArtifacts[0].sha256.slice(0, 12))
                        : ""
                    color: Theme.muted
                    font.pixelSize: Theme.caption
                    font.family: Theme.mono
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.parityReport && (pane.parityReport.installedArtifacts || []).length > 0
                    text: pane.parityReport && (pane.parityReport.installedArtifacts || []).length > 0
                        ? qsTr("Installed: %1 (%2)").arg(pane.parityReport.installedArtifacts[0].fileName).arg(pane.parityReport.installedArtifacts[0].sha256.slice(0, 12))
                        : ""
                    color: Theme.muted
                    font.pixelSize: Theme.caption
                    font.family: Theme.mono
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.parityReport && (pane.parityReport.strayModJars || []).length > 0
                    text: pane.parityReport
                        ? qsTr("Stray test/probe JARs in mods/: %1").arg((pane.parityReport.strayModJars || []).map(j => j.fileName).join(", "))
                        : ""
                    color: Theme.amber
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.parityReport && (pane.parityReport.notes || []).length > 0
                    text: pane.parityReport ? (pane.parityReport.notes || []).join("\n") : ""
                    color: Theme.amber
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                RowLayout {
                    Layout.fillWidth: true
                    spacing: Theme.space2
                    CButton {
                        objectName: "mcAttachParityButton"
                        text: qsTr("Attach to chat")
                        quiet: true
                        implicitHeight: Theme.compactHeight
                        enabled: !!pane.sessionId && !!pane.parityReport
                        onClicked: pane.attachEvidence("Verified SHA-256 build parity report:", pane.parityReport)
                    }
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
                    onAccepted: pane.runResolveResource()
                }
                CButton {
                    objectName: "mcResolveResourceButton"
                    text: pane.loadingResource ? qsTr("Resolving…") : qsTr("Resolve")
                    prominent: true
                    implicitHeight: Theme.controlHeight
                    enabled: !pane.loadingResource && resourceField.text.trim().length > 0 && (!!pane.projectCwd || !!pane.selectedLinkId)
                    onClicked: pane.runResolveResource()
                }
            }
            ColumnLayout {
                visible: !!pane.resourceResult
                Layout.fillWidth: true
                spacing: Theme.space1
                CText {
                    objectName: "mcResourceSummary"
                    text: pane.resourceResult
                        ? (pane.resourceResult.winner
                            ? qsTr("Winner: %1 (%2 · %3 · %4)").arg(pane.resourceResult.winner.sourceName).arg(pane.resourceResult.semantics).arg(pane.resourceResult.orderSource).arg(pane.resourceResult.confidence)
                            : qsTr("Winner unknown (%1 · order: %2 · %3 layers)").arg(pane.resourceResult.semantics).arg(pane.resourceResult.orderSource).arg((pane.resourceResult.layers || []).length))
                        : ""
                    color: pane.resourceResult && pane.resourceResult.confidence === "verified_static" ? Theme.success : Theme.amber
                    font.pixelSize: Theme.secondary
                    font.weight: Font.DemiBold
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.resourceResult && Array.isArray(pane.resourceResult.mergedTagValues)
                    text: pane.resourceResult && Array.isArray(pane.resourceResult.mergedTagValues)
                        ? qsTr("Merged tag values: %1").arg(pane.resourceResult.mergedTagValues.join(", "))
                        : ""
                    color: Theme.muted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CText {
                    visible: !!pane.resourceResult && !!pane.resourceResult.runtimeCheckHint
                    text: pane.resourceResult ? String(pane.resourceResult.runtimeCheckHint || "") : ""
                    color: Theme.amber
                    font.pixelSize: Theme.caption
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }
                CButton {
                    objectName: "mcAttachResourceButton"
                    text: qsTr("Attach to chat")
                    quiet: true
                    implicitHeight: Theme.compactHeight
                    enabled: !!pane.sessionId && !!pane.resourceResult
                    onClicked: pane.attachEvidence("Resolved Minecraft resource layers:", pane.resourceResult)
                }
            }
        }
    }

    MinecraftLinkDialog {
        id: linkDialog
        appHost: pane.appHost
        onLinkSubmitted: (targetPath, allowCloud) => pane.addLink(targetPath, allowCloud)
    }
}
