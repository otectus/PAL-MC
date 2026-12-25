import QtQuick
import QtQuick.Layouts
import ".."

// From a commit range to a published file, one step at a time: review what would ship, edit the notes, compare with
// what is published, and send one file to one provider after reading exactly what would be sent.
CSection {
    id: card
    objectName: "mcReleaseCard"
    property var client: null
    property string cwd: ""
    property string sessionId: ""
    property bool asked: false
    property var state: null
    property var reads: []
    property var edition: null
    property string module: ""
    /** The notes field as it was last loaded or saved, and which edition and version it belongs to. */
    property string notesFor: ""
    property string notesSaved: ""
    property var plan: null
    property string planned: ""
    property bool busy: false
    property string problem: ""
    property string info: ""
    /** An attempt started here whose end was not seen yet. */
    property string watching: ""
    readonly property double checkedAt: review.checkedAt
    readonly property bool sending: !!watching || (state?.published || []).some(item => item.active)
    readonly property var editions: review.report?.data?.editions || []
    readonly property var range: { const value = { }; if (fromField.text.trim()) value.from = fromField.text.trim(); if (toField.text.trim()) value.to = toField.text.trim(); if (ends.checked) value.compare = "endpoints"; if (versionField.text.trim()) value.version = versionField.text.trim(); if (fileField.text.trim()) value.file = fileField.text.trim(); if (channelBox.currentIndex > 0) value.channel = channels[channelBox.currentIndex]; return value }
    readonly property var channels: ["", "release", "beta", "alpha"]
    readonly property var sites: [{ id: "modrinth", name: "Modrinth" }, { id: "curseforge", name: "CurseForge" }, { id: "github", name: "GitHub" }]
    readonly property var usable: sites.filter(site => !!state?.project?.[site.id])
    readonly property var site: usable[Math.max(0, siteBox.currentIndex)] || null
    readonly property var gameVersions: gameField.text.trim().split(/[\s,]+/).filter(Boolean)
    /** Everything the reviewed request depends on that can change here. */
    readonly property string request: JSON.stringify([cwd, range, module, site?.id, draft.checked, gameVersions, notes.text])
    readonly property bool reviewed: !!plan?.ready && planned === request
    readonly property bool notesEdited: notes.text !== notesSaved
    title: qsTr("Release")
    description: qsTr("Reviews what a release would contain and drafts its notes. Reading what is published and publishing are separate steps that only you can start.")
    expanded: false
    onExpandedChanged: if (expanded && !asked) load()
    onCwdChanged: { review.clear(); asked = false; state = null; reads = []; edition = null; module = ""; notesFor = ""; notesSaved = ""; notes.text = ""; plan = null; problem = ""; info = ""; busy = false; watching = ""; consent.checked = false; if (expanded) load() }
    onEditionsChanged: { const same = editions.find(item => item.module === module); choose(same || editions[0] || null) }

    function failure(value) { return value && value.error ? String(value.error.message || value.error) : "" }
    function call(method, params, done) {
        const at = cwd; problem = ""; busy = true
        client.call(method, Object.assign({ cwd: at }, params), value => { if (card.cwd !== at) return; card.busy = false; if (failure(value)) { card.problem = failure(value); return } done(value) })
    }
    function accept(value) {
        state = value; const id = watching; if (!id || (value.published || []).some(item => item.operationId === id && item.active)) return
        // It ended. A refusal leaves nothing in the list, so its reason comes from the operation.
        watching = ""; info = ""
        client.call("operations.get", { id: id, sessionId: sessionId }, answer => { if (answer.state === "failed" || answer.state === "cancelled") problem = String(answer.error?.message || ""); else if (answer.state === "completed") info = String(answer.details?.confirmed || "") })
    }
    function load() {
        if (!client || !cwd) return
        asked = true; call("mc.release.state", {}, value => accept(value)); call("mc.release.disclosure", {}, value => { reads = value })
    }
    function choose(next) {
        edition = next; module = next?.module || ""; plan = null; if (!next) return
        const key = module + "\n" + (next.version || ""); if (key === notesFor) return
        if (notesFor && notesEdited) { info = qsTr("Your unsaved notes were kept. Save them before working on another edition."); return }
        client.call("mc.release.notes", { cwd: cwd, module: module, version: next.version || "" }, value => {
            if (card.edition !== next) return
            if (failure(value)) { card.problem = failure(value); return }
            card.notesFor = key; card.notesSaved = value.text ?? next.changelog?.text ?? ""; notes.text = card.notesSaved
        })
    }
    function saveNotes(done) { const text = notes.text; call("mc.release.saveNotes", { module: module, version: edition.version || "", text: text }, () => { notesFor = module + "\n" + (edition?.version || ""); notesSaved = text; if (done) done(); else info = qsTr("Notes saved on this computer.") }) }
    function fetch() { info = ""; call("mc.release.fetch", { consent: consent.checked }, value => { accept(value); info = (value.results || []).map(item => item.ok ? qsTr("%1: %2 versions").arg(item.provider).arg(item.count) : item.provider + ": " + item.message).join("\n"); runReview() }) }
    function lookUp() { info = ""; call("mc.release.repositories", { consent: consent.checked }, value => { info = qsTr("%1 build dependencies looked up.").arg(value.length); runReview() }) }
    function runReview() { review.run("mc_release_review", Object.assign({ modRoot: cwd }, range)) }
    function preview() {
        const wanted = request, ask = () => call("mc.release.preview", { consent: consent.checked, request: Object.assign({}, range, { cwd: cwd, provider: site.id, module: module, draft: draft.checked }, gameVersions.length ? { gameVersions: gameVersions } : {}) }, value => { plan = value; planned = wanted })
        info = ""; plan = null; if (notesEdited || notes.text && !notesFor) saveNotes(ask); else ask()
    }
    function publish() { const digest = plan.digest; plan = null; call("mc.release.publish", { sessionId: sessionId, digest: digest }, value => { watching = value.operationId; info = qsTr("Sending. The outcome appears below."); load() }) }
    function check(id) { info = ""; call("mc.release.reconcile", { operationId: id, consent: true }, value => { info = value.note; load() }) }
    function ink(value) { return value === "published" ? Theme.success : value === "failed" ? Theme.danger : Theme.amber }
    readonly property var stateNames: ({ published: qsTr("Published"), partial: qsTr("Unfinished"), unknown: qsTr("Outcome unknown"), failed: qsTr("Not published") })

    MinecraftQuery { id: review; client: card.client; cwd: card.cwd; subject: JSON.stringify([card.cwd, card.range]) }
    Timer { interval: 1500; repeat: true; running: card.sending && card.visible; onTriggered: { const at = card.cwd; card.client.call("mc.release.state", { cwd: at }, value => { if (card.cwd === at && !card.failure(value)) card.accept(value) }) } }

    // ── what would ship ──
    CText { text: qsTr("Since (tag, branch or commit). Empty takes the newest earlier tag."); color: Theme.muted; font.pixelSize: Theme.caption }
    CField { id: fromField; objectName: "mcReleaseFrom"; Layout.fillWidth: true; placeholderText: qsTr("v1.0.0"); Accessible.name: qsTr("Start of the range") }
    CText { text: qsTr("Up to"); color: Theme.muted; font.pixelSize: Theme.caption }
    CField { id: toField; objectName: "mcReleaseTo"; Layout.fillWidth: true; placeholderText: "HEAD"; Accessible.name: qsTr("End of the range") }
    CCheckBox { id: ends; objectName: "mcReleaseEnds"; text: qsTr("Compare the two ends directly, also when they parted") }
    RowLayout {
        Layout.fillWidth: true
        spacing: Theme.space1
        CField { id: versionField; objectName: "mcReleaseVersion"; Layout.fillWidth: true; Layout.preferredWidth: 1; placeholderText: qsTr("Version, if not the project’s"); Accessible.name: qsTr("Version") }
        CField { id: fileField; objectName: "mcReleaseFile"; Layout.fillWidth: true; Layout.preferredWidth: 1; placeholderText: qsTr("File, if several fit"); Accessible.name: qsTr("File name") }
    }
    CComboBox { id: channelBox; objectName: "mcReleaseChannel"; Layout.fillWidth: true; model: [qsTr("Channel from the version"), qsTr("Release"), qsTr("Beta"), qsTr("Alpha")]; Accessible.name: qsTr("Channel") }
    CButton { objectName: "mcReleaseReview"; text: review.busy ? qsTr("Stop") : qsTr("Review release"); prominent: !review.report && !review.busy; implicitHeight: Theme.compactHeight; enabled: !!card.client && !!card.cwd; onClicked: review.busy ? review.cancel() : card.runReview() }
    CText { visible: !!review.error; objectName: "mcReleaseError"; text: review.error; color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
    CText { visible: !!review.report && !review.current && !review.busy && !review.error; objectName: "mcReleaseStale"; text: qsTr("The range or choice changed since this review. Review again to use it."); color: Theme.amber; font.pixelSize: Theme.caption }
    MinecraftReport { objectName: "mcReleaseReport"; Layout.fillWidth: true; visible: !!review.report; report: review.report; client: card.client; cwd: card.cwd }

    // ── notes ──
    ColumnLayout {
        visible: !!card.edition
        Layout.fillWidth: true
        spacing: Theme.space1
        CText { text: qsTr("Edition"); color: Theme.muted; font.pixelSize: Theme.caption }
        CComboBox { objectName: "mcReleaseEdition"; Layout.fillWidth: true; model: card.editions.map(item => (item.displayName || item.modIds[0] || item.module) + " · " + item.loader + " " + (item.mcVersion || "") + " · " + (item.version || qsTr("no version")) + (item.file ? "" : " · " + qsTr("no file"))); currentIndex: Math.max(0, card.editions.findIndex(item => item.module === card.module)); Accessible.name: qsTr("Edition"); onActivated: index => card.choose(card.editions[index]) }
        CText { text: qsTr("Release notes") + (card.notesEdited ? " · " + qsTr("not saved") : ""); color: Theme.muted; font.pixelSize: Theme.caption }
        CTextArea { id: notes; objectName: "mcReleaseNotes"; Layout.fillWidth: true; Layout.minimumHeight: Theme.controlHeight * 3; Accessible.name: qsTr("Release notes") }
        Flow {
            Layout.fillWidth: true
            spacing: Theme.space1
            CButton { objectName: "mcReleaseSaveNotes"; text: qsTr("Save notes"); quiet: true; implicitHeight: Theme.compactHeight; enabled: card.notesEdited && !card.busy; onClicked: card.saveNotes() }
            CButton { objectName: "mcReleaseUseDraft"; text: qsTr("Insert draft"); help: qsTr("Adds the draft from the commit range below what is written. Each line’s evidence is in the review."); quiet: true; implicitHeight: Theme.compactHeight; enabled: !!card.edition?.draft; onClicked: notes.text = [notes.text.trim(), card.edition.draft].filter(Boolean).join("\n\n") }
            CButton { objectName: "mcReleaseUseChangelog"; visible: !!card.edition?.changelog; text: qsTr("Use the changelog"); help: card.edition?.changelog?.from || ""; quiet: true; implicitHeight: Theme.compactHeight; onClicked: notes.text = card.edition.changelog.text }
        }
    }

    // ── provider projects and keys ──
    CButton { id: setupToggle; property bool open: false; objectName: "mcReleaseSetupToggle"; text: open ? qsTr("Hide projects and keys") : qsTr("Projects and keys"); quiet: true; implicitHeight: Theme.compactHeight; onClicked: open = !open }
    MinecraftReleaseSetup {
        objectName: "mcReleaseSetup"
        visible: setupToggle.open && !!card.state
        Layout.fillWidth: true
        client: card.client; cwd: card.cwd; project: card.state?.project || ({}); keys: card.state?.keys || []
        suggestions: review.report?.data?.suggestions || []
        mods: { const seen = {}; for (const item of card.editions) for (const entry of item.dependencies) if (!/^(?:minecraft|forge|neoforge|java|fabricloader|fabric-loader|quilt_loader)$/.test(entry.modId) && (!seen[entry.modId] || entry.relation === "required")) seen[entry.modId] = entry; return Object.keys(seen).sort().map(id => ({ modId: id, relation: seen[id].relation })) }
        onChanged: value => { card.accept(value); card.plan = null; card.client.call("mc.release.disclosure", { cwd: card.cwd }, answer => { if (!card.failure(answer)) card.reads = answer }) }
    }

    // ── reading ──
    CText { objectName: "mcReleaseDisclosure"; text: card.reads.length ? card.reads.map(item => qsTr("%1 (%2) would learn that you look at %3%4.").arg(item.name).arg(item.host).arg(item.sends).arg(item.key ? qsTr(", with your key") : item.needsKey ? qsTr("; it needs a key first") : "")).join("\n") : qsTr("No provider project is set, so there is nothing to compare with yet."); color: Theme.muted; font.pixelSize: Theme.caption }
    CCheckBox { id: consent; objectName: "mcReleaseConsent"; text: qsTr("PAL may contact these providers, and for repositories tell them which build dependencies are looked up") }
    Flow {
        Layout.fillWidth: true
        spacing: Theme.space1
        CButton { objectName: "mcReleaseFetch"; text: qsTr("Read what is published"); quiet: true; implicitHeight: Theme.compactHeight; enabled: consent.checked && card.reads.length > 0 && !card.busy; onClicked: card.fetch() }
        CButton { objectName: "mcReleaseRepositories"; text: qsTr("Check build dependencies"); quiet: true; implicitHeight: Theme.compactHeight; enabled: consent.checked && !!card.cwd && !card.busy; onClicked: card.lookUp() }
    }
    Repeater {
        model: card.state?.remote || []
        CText { required property var modelData; text: qsTr("%1: %2 versions, newest %3, read %4").arg(modelData.title || modelData.project).arg(modelData.count).arg(modelData.newest[0]?.version || "—").arg(new Date(modelData.fetched).toLocaleString(Qt.locale(), Locale.ShortFormat)); color: Theme.muted; font.pixelSize: Theme.caption }
    }

    // ── publishing ──
    ColumnLayout {
        visible: !!card.edition && card.usable.length > 0
        Layout.fillWidth: true
        spacing: Theme.space1
        CText { text: qsTr("Publish to"); color: Theme.muted; font.pixelSize: Theme.caption }
        CComboBox { id: siteBox; objectName: "mcReleaseSite"; Layout.fillWidth: true; model: card.usable.map(item => item.name); Accessible.name: qsTr("Provider") }
        CField { id: gameField; objectName: "mcReleaseGames"; Layout.fillWidth: true; placeholderText: qsTr("Minecraft versions: %1").arg(card.edition?.mcVersion || "—"); Accessible.name: qsTr("Minecraft versions to list") }
        CCheckBox { id: draft; objectName: "mcReleaseDraft"; checked: true; text: qsTr("Keep it from the public until I release it on the site") }
        CButton { objectName: "mcReleasePreview"; text: qsTr("Review publishing"); prominent: !card.reviewed; implicitHeight: Theme.compactHeight; enabled: consent.checked && review.current && !!card.edition?.file && !!card.site && !card.busy; onClicked: card.preview() }
        CText { visible: !!card.plan && !card.plan.ready && card.planned === card.request; objectName: "mcReleaseBlockers"; text: (card.plan?.blockers || []).map(item => "• " + item).join("\n"); color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
        CText { visible: !!card.plan && card.planned !== card.request; objectName: "mcReleasePlanStale"; text: qsTr("Something changed since this review. Review publishing again."); color: Theme.amber; font.pixelSize: Theme.caption }
        ColumnLayout {
            visible: card.reviewed
            Layout.fillWidth: true
            spacing: Theme.space1
            CText { objectName: "mcReleasePlan"; text: card.plan?.review || ""; color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono; wrapMode: Text.WrapAnywhere }
            CText { visible: !card.sessionId; text: qsTr("Open a conversation to publish."); color: Theme.amber; font.pixelSize: Theme.caption }
            CButton { objectName: "mcReleasePublish"; text: draft.checked ? qsTr("Send to %1").arg(card.site?.name || "") : qsTr("Publish on %1").arg(card.site?.name || ""); prominent: true; implicitHeight: Theme.compactHeight; enabled: card.reviewed && !card.busy && !!card.sessionId; onClicked: card.publish() }
        }
    }
    CText { visible: !!card.problem; objectName: "mcReleaseProblem"; text: card.problem; color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
    CText { visible: !!card.info; objectName: "mcReleaseInfo"; text: card.info; color: Theme.success; font.pixelSize: Theme.caption }
    Repeater {
        model: (card.state?.published || []).slice(0, 12)
        ColumnLayout {
            id: sent
            required property var modelData
            required property int index
            Layout.fillWidth: true
            spacing: 0
            CText { objectName: "mcReleaseSent_" + sent.index; text: (sent.modelData.active ? qsTr("Sending") : card.stateNames[sent.modelData.state]) + " · " + (card.sites.find(item => item.id === sent.modelData.provider)?.name || "") + " · " + sent.modelData.version + " · " + new Date(sent.modelData.at).toLocaleString(Qt.locale(), Locale.ShortFormat); color: card.ink(sent.modelData.state); font.pixelSize: Theme.secondary }
            CText { visible: text.length > 0; text: sent.modelData.note; color: Theme.muted; font.pixelSize: Theme.caption }
            RowLayout {
                spacing: Theme.space1
                CButton { objectName: "mcReleaseCheck_" + sent.index; visible: sent.modelData.state !== "published" && !sent.modelData.active; text: qsTr("Check what happened"); help: qsTr("Looks on the provider. Nothing is sent again."); quiet: true; implicitHeight: Theme.compactHeight; enabled: !card.busy; onClicked: card.check(sent.modelData.operationId) }
                CButton { objectName: "mcReleaseStop_" + sent.index; visible: sent.modelData.active; text: qsTr("Stop"); danger: true; quiet: true; implicitHeight: Theme.compactHeight; onClicked: card.client.call("operations.cancel", { sessionId: card.sessionId, id: sent.modelData.operationId }, value => { card.problem = card.failure(value) }) }
                CButton { visible: /^https:\/\//.test(sent.modelData.url); text: qsTr("Open page"); help: sent.modelData.url; quiet: true; implicitHeight: Theme.compactHeight; onClicked: Qt.openUrlExternally(sent.modelData.url) }
            }
        }
    }
}
