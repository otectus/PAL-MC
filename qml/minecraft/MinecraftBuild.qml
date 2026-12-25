import QtQuick
import QtQuick.Layouts
import ".."

// Runs a project's Gradle tasks on a disposable copy: choose, review the exact command, start, and read the receipt.
// Nothing here changes the project; what a run wrote becomes a change set that is reviewed like any other.
CSection {
    id: card
    objectName: "mcBuildCard"
    property var client: null
    property string cwd: ""
    property string sessionId: ""
    property bool asked: false
    property var tasks: []
    property var runs: []
    property var active: []
    property var usage: null
    property var plan: null
    property string planned: ""
    property bool busy: false
    property double checkedAt: 0
    property string problem: ""
    property string info: ""
    property string openRun: ""
    property var detail: null
    property var folders: []
    /** Everything the reviewed command depends on. A change here asks for another review. */
    readonly property string request: JSON.stringify([cwd, taskField.text.trim(), network.checked])
    readonly property bool reviewed: !!plan && planned === request
    title: qsTr("Build and test")
    description: qsTr("Runs Gradle on a disposable copy of this project, without your accounts, home folder or, unless you allow it, the network. Each result is recorded with the exact source it came from.")
    expanded: false
    onExpandedChanged: if (expanded && !asked) load()
    onCwdChanged: { asked = false; checkedAt = 0; tasks = []; runs = []; active = []; plan = null; detail = null; openRun = ""; problem = ""; info = ""; busy = false; if (expanded) load() }

    function failure(value) { return value && value.error ? String(value.error.message || value.error) : "" }
    function load() {
        if (!client || !cwd) return
        asked = true; refresh()
        client.call("mc.run", { name: "mc_gradle_plan", args: { modRoot: cwd }, cwd: cwd }, value => {
            if (failure(value)) { problem = failure(value); return }
            const table = (value.tables || []).find(item => item.id === "tasks")
            tasks = (table?.rows || []).map(row => ({ path: row[0], purpose: row[1], note: row[5] || "" })).filter(item => item.purpose !== "client")
        })
    }
    function refresh() {
        client.call("mc.build.list", { cwd: cwd }, value => {
            if (failure(value)) { problem = failure(value); return }
            const ended = active.length > (value.active || []).length
            runs = value.runs || []; active = value.active || []; usage = value.usage || null; checkedAt = Date.now()
            if (ended && runs.length) show(runs[0].id)
        })
        if (sessionId) client.call("workspace.roots", { sessionId: sessionId }, value => { folders = failure(value) ? [] : (value.roots || []).filter(root => root.policy?.write) })
    }
    function review() {
        const wanted = request; problem = ""; info = ""; busy = true; plan = null
        client.call("mc.build.preview", { cwd: cwd, tasks: taskField.text.trim().split(/\s+/).filter(Boolean), network: network.checked }, value => {
            busy = false
            if (failure(value)) { problem = failure(value); return }
            plan = value; planned = wanted
        })
    }
    function start() {
        problem = ""; busy = true
        client.call("mc.build.start", { sessionId: sessionId, digest: plan.digest }, value => {
            busy = false; plan = null
            if (failure(value)) { problem = failure(value); return }
            info = qsTr("Started. You can keep working; the result appears here."); refresh()
        })
    }
    function stop(id) { client.call("operations.cancel", { sessionId: sessionId, id: id }, value => { problem = failure(value); refresh() }) }
    function show(id) {
        openRun = id; detail = null
        client.call("mc.build.get", { id: id }, value => { if (openRun !== id) return; if (failure(value)) problem = failure(value); else detail = value })
    }
    function propose(what) {
        problem = ""; info = ""
        client.call("mc.build.propose", { sessionId: sessionId, id: openRun, what: what }, value => {
            if (failure(value)) { problem = failure(value); return }
            if ((value.left || []).length) info = qsTr("%1 files are not text or are too large, and were left out.").arg(value.left.length)
            WorkbenchState.openReview(value.set.id, sessionId)
        })
    }
    function ink(state) { return state === "passed" ? Theme.success : state === "skipped" || state === "cancelled" ? Theme.muted : state === "unconfirmed" || state === "missing_dependency" || state === "needs_eula" ? Theme.amber : Theme.danger }
    readonly property var stateNames: ({ passed: qsTr("Passed"), failed: qsTr("Failed"), cancelled: qsTr("Stopped"), timed_out: qsTr("Took too long"), missing_dependency: qsTr("Missing files"), needs_eula: qsTr("Needs the EULA"), out_of_memory: qsTr("Out of memory"), skipped: qsTr("Nothing to do"), unconfirmed: qsTr("Not confirmed") })

    Timer { interval: 1500; repeat: true; running: card.active.length > 0 && card.visible; onTriggered: card.refresh() }

    CText { text: qsTr("Tasks"); color: Theme.muted; font.pixelSize: Theme.caption }
    CField { id: taskField; objectName: "mcBuildTasks"; Layout.fillWidth: true; text: "build"; placeholderText: ":neoforge:build"; Accessible.name: qsTr("Gradle tasks") }
    Flow {
        Layout.fillWidth: true
        spacing: Theme.space1
        Repeater {
            model: card.tasks.slice(0, 24)
            CButton {
                required property var modelData
                required property int index
                objectName: "mcBuildTask_" + index
                text: modelData.path; help: modelData.purpose + (modelData.note ? " · " + modelData.note : ""); quiet: true; implicitHeight: Theme.compactHeight
                onClicked: taskField.text = modelData.path
            }
        }
    }
    CCheckBox { id: network; objectName: "mcBuildNetwork"; text: qsTr("Allow network access for this run"); }
    CButton {
        objectName: "mcBuildReview"
        text: qsTr("Review run"); prominent: !card.reviewed; implicitHeight: Theme.compactHeight
        enabled: !card.busy && !!card.client && !!card.cwd && taskField.text.trim().length > 0
        onClicked: card.review()
    }
    CText { visible: !!card.problem; objectName: "mcBuildProblem"; text: card.problem; color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
    CText { visible: !!card.info; objectName: "mcBuildInfo"; text: card.info; color: Theme.success; font.pixelSize: Theme.caption }
    ColumnLayout {
        visible: card.reviewed
        Layout.fillWidth: true
        spacing: Theme.space1
        CText { objectName: "mcBuildPlan"; text: card.plan?.review || ""; color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono; wrapMode: Text.WrapAnywhere }
        CButton { objectName: "mcBuildStart"; text: qsTr("Start"); prominent: true; implicitHeight: Theme.compactHeight; enabled: card.reviewed && !card.busy && !!card.sessionId; onClicked: card.start() }
        CText { visible: !card.sessionId; text: qsTr("Open a conversation to start a run."); color: Theme.amber; font.pixelSize: Theme.caption }
    }
    Repeater {
        model: card.active
        ColumnLayout {
            id: going
            required property var modelData
            required property int index
            Layout.fillWidth: true
            spacing: 0
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CText { objectName: "mcBuildActive_" + going.index; text: (going.modelData.state === "queued" ? qsTr("Waiting: %1") : qsTr("Running: %1")).arg(going.modelData.tasks.join(" ")); color: Theme.accentText; font.pixelSize: Theme.secondary; Layout.fillWidth: true }
                CButton { objectName: "mcBuildStop_" + going.index; text: qsTr("Stop"); danger: true; quiet: true; implicitHeight: Theme.compactHeight; visible: going.modelData.sessionId === card.sessionId; onClicked: card.stop(going.modelData.operationId) }
            }
            CText { visible: text.length > 0; text: going.modelData.last || ""; color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono; elide: Text.ElideRight; maximumLineCount: 1 }
        }
    }
    Repeater {
        model: card.runs.slice(0, 10)
        ColumnLayout {
            id: run
            required property var modelData
            required property int index
            readonly property bool open: card.openRun === modelData.id
            Layout.fillWidth: true
            spacing: Theme.space1
            CButton {
                objectName: "mcBuildRun_" + run.index
                alignLeft: true; quiet: true; implicitHeight: Theme.compactHeight; Layout.fillWidth: true
                text: (card.stateNames[run.modelData.state] || run.modelData.state) + " · " + run.modelData.plan.tasks.join(" ") + " · " + new Date(run.modelData.created).toLocaleString(Qt.locale(), Locale.ShortFormat)
                onClicked: if (run.open) card.openRun = ""; else card.show(run.modelData.id)
            }
            CText { objectName: "mcBuildSummary_" + run.index; text: run.modelData.summary; color: card.ink(run.modelData.state); font.pixelSize: Theme.caption }
            ColumnLayout {
                visible: run.open && !!card.detail
                Layout.fillWidth: true
                spacing: Theme.space1
                CText { objectName: "mcBuildStale"; visible: !!card.detail?.stale; text: qsTr("The project changed since this run, so it says nothing about the current files."); color: Theme.amber; font.pixelSize: Theme.caption }
                CText { visible: text.length > 0; text: (card.detail?.diagnostics || []).slice(0, 30).map(item => (item.path ? item.path + (item.line ? ":" + item.line : "") + "  " : "") + item.text).join("\n"); color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono }
                CText { visible: text.length > 0; text: (card.detail?.tests?.failures || []).slice(0, 30).map(item => qsTr("Failed test: %1 — %2").arg(item.name).arg(item.text)).join("\n"); color: Theme.danger; font.pixelSize: Theme.caption }
                Repeater {
                    model: run.open ? (card.detail?.artifacts || []).filter(item => !item.auxiliary) : []
                    ColumnLayout {
                        id: built
                        required property var modelData
                        Layout.fillWidth: true
                        spacing: 0
                        CText { text: built.modelData.fileName + " · SHA-256 " + built.modelData.sha256; color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono; wrapMode: Text.WrapAnywhere }
                        Repeater {
                            model: built.modelData.kept && run.modelData.state === "passed" ? card.folders.filter(root => root.path !== card.cwd) : []
                            CButton {
                                required property var modelData
                                required property int index
                                objectName: "mcBuildInstall_" + index
                                text: qsTr("Propose for %1").arg(modelData.label || modelData.path.split("/").pop()); help: qsTr("Review replacing the older file in mods/ of %1").arg(modelData.path); quiet: true; implicitHeight: Theme.compactHeight
                                onClicked: card.propose({ kind: "jar", sha256: built.modelData.sha256, rootId: modelData.id })
                            }
                        }
                    }
                }
                CText { visible: text.length > 0; text: (card.detail?.changed || []).slice(0, 40).map(item => item.change + "  " + item.path).join("\n"); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
                CButton { objectName: "mcBuildPropose"; visible: (card.detail?.changed || []).length > 0; text: qsTr("Review these files as changes"); quiet: true; implicitHeight: Theme.compactHeight; enabled: !!card.sessionId; onClicked: card.propose({ kind: "generated" }) }
                CButton { id: output; property bool open: false; objectName: "mcBuildOutput"; text: open ? qsTr("Hide output") : qsTr("Output"); quiet: true; implicitHeight: Theme.compactHeight; onClicked: open = !open }
                CText { visible: output.open; objectName: "mcBuildOutputText"; text: (card.detail?.outputCut ? qsTr("Only the end of the output is kept.") + "\n" : "") + (card.detail?.output || "").slice(-8000); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono; wrapMode: Text.WrapAnywhere }
            }
        }
    }
    RowLayout {
        visible: card.runs.length > 0
        spacing: Theme.space2
        CText { text: card.usage ? qsTr("Recorded builds and PAL’s Gradle files use %1 MB.").arg(Math.round(card.usage.bytes / 1048576)) : ""; color: Theme.muted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
        CButton { objectName: "mcBuildClear"; text: qsTr("Forget this project’s runs"); quiet: true; implicitHeight: Theme.compactHeight; enabled: card.active.length === 0; onClicked: card.client.call("mc.build.clear", { cwd: card.cwd }, value => { card.problem = card.failure(value); card.openRun = ""; card.detail = null; card.refresh() }) }
    }
}
