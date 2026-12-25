import QtQuick
import QtQuick.Layouts
import ".."
import "Reports.js" as Reports

// Shows any finished analysis: what it concluded, what blocks it, the evidence, and what it did not look at.
ColumnLayout {
    id: view
    property var report: null
    property var client: null
    property string cwd: ""
    property bool detailsOpen: false
    property int shown: 5
    property var extra: ({})
    property string pageError: ""
    // What the user marked or unmarked since this report was made, by fingerprint.
    property var marks: ({})
    property bool intendedOpen: false
    /** Findings chosen for the next message, by fingerprint; none means the whole report. */
    property bool selectable: false
    property var chosen: ({})
    readonly property var chosenList: findings.concat(intended).map(f => f.fingerprint).filter(id => !!id && chosen[id])
    readonly property var steps: report?.data?.steps || []
    /** What a report that is not a list of findings says, such as a build comparison opened as a step. */
    readonly property string plain: {
        const lines = Object.keys(report?.checks || {}).map(key => Reports.words(key.replace(/([A-Z])/g, " $1").toLowerCase()) + ": " + report.checks[key].result + (report.checks[key].reason ? " — " + report.checks[key].reason : ""))
        return lines.concat((report?.layers || []).map(layer => (layer.orderIndex ?? "?") + "  " + layer.sourceName + " · " + (layer.state || ""))).concat(report?.notes || []).join("\n")
    }
    readonly property var everything: (report?.findings || []).map(f => ({ f: f, was: false })).concat((report?.intended || []).map(f => ({ f: f, was: true })))
    readonly property var findings: everything.filter(e => !(marks[e.f.fingerprint] ?? e.was)).map(e => e.f)
    readonly property var intended: everything.filter(e => marks[e.f.fingerprint] ?? e.was).map(e => e.f)
    readonly property var ranked: findings.slice().sort((a, b) => rank(a.severity) - rank(b.severity))
    readonly property var omissions: report?.omissions || []
    spacing: Theme.space1
    onReportChanged: { shown = 5; detailsOpen = false; extra = ({}); pageError = ""; marks = ({}); chosen = ({}); intendedOpen = false }

    function rank(severity) { return severity === "error" ? 0 : severity === "warning" ? 1 : 2 }
    function ink(severity) { return severity === "error" ? Theme.danger : severity === "warning" ? Theme.amber : Theme.muted }
    function verdictInk(value) {
        const text = String(value || "")
        if (/^(ok|clean|clear|aligned|complete|completable|ready|ready_to_review|ready_for_review|compatible|resolved|equal|no_problems|passed|installed_and_loaded|exact_match|exact_match_renamed)$/.test(text)) return Theme.success
        return /(error|failed|broken|blocked|incompatible|not_ready|mismatch)/.test(text) || /^(no|other_mod|problems|problems_found|dependencies_unmet|duplicate_mod_id|older_build_installed)$/.test(text) ? Theme.danger : Theme.amber
    }
    function choose(finding, on) { const next = Object.assign({}, chosen); if (on) next[finding.fingerprint] = true; else delete next[finding.fingerprint]; chosen = next }
    function mark(finding, pinned) {
        const id = report.reportId
        client.call("mc.pin", { reportId: id, fingerprint: finding.fingerprint, pinned: pinned, cwd: cwd }, value => {
            if (!view.report || view.report.reportId !== id) return
            if (value.error) { view.pageError = String(value.error.message || value.error); return }
            const next = Object.assign({}, view.marks); next[value.fingerprint] = value.pinned; view.marks = next
        })
    }
    function loadMore(field) {
        const start = (extra[field]?.next) ?? (report.omissions.find(o => o.field === field)?.returned || 0), id = report.reportId
        client.call("mc.page", { reportId: id, field: field, offset: start, cwd: cwd }, value => {
            if (!view.report || view.report.reportId !== id) return
            if (value.error) { view.pageError = String(value.error.message || value.error); return }
            const next = Object.assign({}, view.extra), known = next[field]?.items || []
            next[field] = { items: known.concat(value.items || []), next: value.nextOffset === undefined ? null : value.nextOffset, total: value.total }
            view.extra = next
        })
    }

    CText {
        objectName: "mcReportVerdict"
        visible: !!view.report
        text: view.report ? String(view.report.verdict || "").replace(/_/g, " ") + " · " + (view.report.summary || "") : ""
        color: view.verdictInk(view.report?.verdict); font.weight: Font.DemiBold; font.pixelSize: Theme.secondary
    }
    CText {
        visible: !!view.report && view.report.confidence !== "verified"
        text: view.report?.confidence === "partial" ? qsTr("Partly established: see what was not covered below.") : qsTr("Not established from the files alone.")
        color: Theme.amber; font.pixelSize: Theme.caption
    }
    Repeater {
        model: view.ranked.slice(0, view.shown)
        ColumnLayout {
            id: finding
            required property var modelData
            required property int index
            property bool open: false
            Layout.fillWidth: true
            spacing: 0
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CText {
                    objectName: "mcFinding_" + finding.index
                    text: (finding.modelData.severity === "error" ? qsTr("Problem") : finding.modelData.severity === "warning" ? qsTr("Warning") : qsTr("Note")) + ": " + finding.modelData.title
                    color: view.ink(finding.modelData.severity); font.pixelSize: Theme.secondary
                }
                CButton {
                    text: finding.open ? qsTr("Hide") : qsTr("Evidence")
                    help: qsTr("Details and evidence for: %1").arg(finding.modelData.title)
                    quiet: true; implicitHeight: Theme.compactHeight
                    onClicked: finding.open = !finding.open
                }
            }
            CButton {
                objectName: "mcIntended_" + finding.index
                visible: finding.open && !!view.client && !!finding.modelData.fingerprint
                text: qsTr("This is intended"); help: qsTr("Leave this out of later reports until the files it refers to change"); quiet: true; implicitHeight: Theme.compactHeight
                onClicked: view.mark(finding.modelData, true)
            }
            CText { visible: finding.open && !!finding.modelData.detail; text: finding.modelData.detail || ""; color: Theme.text; font.pixelSize: Theme.caption }
            CCheckBox {
                objectName: "mcChoose_" + finding.index
                visible: finding.open && view.selectable && !!finding.modelData.fingerprint
                text: qsTr("Attach this finding"); Accessible.description: finding.modelData.title
                checked: !!view.chosen[finding.modelData.fingerprint]
                onClicked: { const on = checked; view.choose(finding.modelData, on); checked = Qt.binding(() => !!view.chosen[finding.modelData.fingerprint]) }
            }
            Repeater {
                model: finding.open ? finding.modelData.evidence || [] : []
                MinecraftSource { required property var modelData; Layout.fillWidth: true; client: view.client; cwd: view.cwd; reportId: view.report?.reportId || ""; span: modelData }
            }
            CText { visible: finding.open; text: qsTr("%1 · %2").arg(finding.modelData.confidence).arg(finding.modelData.rule); color: Theme.muted; font.pixelSize: Theme.caption }
            CText { visible: !!finding.modelData.next; text: qsTr("Next: %1").arg(finding.modelData.next || ""); color: Theme.accentText; font.pixelSize: Theme.caption }
        }
    }
    CButton {
        objectName: "mcMoreFindings"
        visible: view.ranked.length > view.shown
        text: qsTr("Show %1 more").arg(Math.min(20, view.ranked.length - view.shown)); quiet: true; implicitHeight: Theme.compactHeight
        onClicked: view.shown += 20
    }
    CButton {
        objectName: "mcIntendedList"
        visible: view.intended.length > 0
        text: view.intendedOpen ? qsTr("Hide what you marked as intended") : qsTr("%1 marked as intended").arg(view.intended.length); quiet: true; implicitHeight: Theme.compactHeight
        onClicked: view.intendedOpen = !view.intendedOpen
    }
    Repeater {
        model: view.intendedOpen ? view.intended : []
        RowLayout {
            id: pin
            required property var modelData
            required property int index
            Layout.fillWidth: true
            spacing: Theme.space2
            CText { text: pin.modelData.title; color: Theme.muted; font.pixelSize: Theme.caption }
            CButton {
                objectName: "mcUnmark_" + pin.index
                visible: !!view.client
                text: qsTr("Report it again"); help: qsTr("Stop treating this as intended: %1").arg(pin.modelData.title); quiet: true; implicitHeight: Theme.compactHeight
                onClicked: view.mark(pin.modelData, false)
            }
        }
    }
    CText { objectName: "mcPlain"; visible: text.length > 0; text: view.plain; color: Theme.text; font.pixelSize: Theme.caption }
    // The full reports an answer was put together from.
    Repeater {
        model: view.steps
        ColumnLayout {
            id: step
            required property var modelData
            required property int index
            property var whole: null
            property string error: ""
            property bool open: false
            function toggle() {
                open = !open
                if (!open || whole || !view.client) return
                error = ""; const id = modelData.reportId
                view.client.call("mc.report", { reportId: id, cwd: view.cwd }, value => { if (step.modelData.reportId !== id) return; if (value.error) step.error = String(value.error.message || value.error); else step.whole = value })
            }
            Layout.fillWidth: true
            spacing: 0
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space2
                CText { text: qsTr("Step %1: %2 · %3").arg(step.index + 1).arg(step.modelData.title).arg(Reports.words(step.modelData.verdict)); color: Theme.muted; font.pixelSize: Theme.caption }
                CButton {
                    objectName: "mcStep_" + step.index
                    visible: !!view.client && !!step.modelData.reportId
                    text: step.open ? qsTr("Close") : qsTr("Full report"); help: qsTr("Everything “%1” found").arg(step.modelData.title); quiet: true; implicitHeight: Theme.compactHeight
                    onClicked: step.toggle()
                }
            }
            CText { visible: step.open && !!step.error; text: step.error; color: Theme.danger; font.pixelSize: Theme.caption }
            Loader {
                id: nested
                Layout.fillWidth: true
                Layout.leftMargin: Theme.space2
                active: step.open && !!step.whole
                visible: active
                // Loaded by name, because a component cannot contain itself.
                onActiveChanged: if (active) setSource("MinecraftReport.qml", { objectName: "mcStepReport", report: step.whole, client: view.client, cwd: view.cwd })
            }
        }
    }
    CText { visible: !!view.report && (view.report.next || []).length > 0; text: (view.report?.next || []).map(step => "• " + step).join("\n"); color: Theme.accentText; font.pixelSize: Theme.caption }
    CButton {
        objectName: "mcReportDetails"
        visible: !!view.report
        text: view.detailsOpen ? qsTr("Hide tables and coverage") : qsTr("Tables and coverage"); quiet: true; implicitHeight: Theme.compactHeight
        onClicked: view.detailsOpen = !view.detailsOpen
    }
    Loader {
        Layout.fillWidth: true
        active: view.detailsOpen && !!view.report
        visible: active
        sourceComponent: ColumnLayout {
            spacing: Theme.space2
            Repeater {
                model: view.report?.tables || []
                ColumnLayout {
                    id: table
                    required property var modelData
                    required property int index
                    Layout.fillWidth: true
                    spacing: 0
                    CText { text: qsTr("%1 (%2)").arg(table.modelData.title).arg(table.modelData.total); font.pixelSize: Theme.secondary; font.weight: Font.DemiBold }
                    CText { text: table.modelData.columns.join("  |  "); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
                    CText { text: table.modelData.rows.slice(0, 40).map(row => row.join("  |  ")).join("\n"); color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono }
                    CText { visible: table.modelData.total > Math.min(40, table.modelData.rows.length); text: qsTr("%1 more rows are not shown here.").arg(table.modelData.total - Math.min(40, table.modelData.rows.length)); color: Theme.muted; font.pixelSize: Theme.caption }
                }
            }
            CText { visible: (view.report?.limitations || []).length > 0; text: qsTr("Not covered:") + "\n" + (view.report?.limitations || []).map(line => "• " + line).join("\n"); color: Theme.amber; font.pixelSize: Theme.caption }
            CText {
                visible: !!view.report?.coverage
                readonly property var coverage: view.report?.coverage || ({})
                text: qsTr("Read %1 of %2 files; %3 skipped, %4 left out.").arg(coverage.read || 0).arg(coverage.considered || 0).arg(coverage.skipped || 0).arg(coverage.omitted || 0)
                    + (coverage.reasons ? "\n" + Object.keys(coverage.reasons).map(key => key + ": " + coverage.reasons[key]).join(" · ") : "")
                color: Theme.muted; font.pixelSize: Theme.caption
            }
            CText { text: qsTr("Report %1").arg(view.report?.reportId || ""); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
        }
    }
    Repeater {
        model: view.omissions
        ColumnLayout {
            id: omission
            required property var modelData
            readonly property var loaded: view.extra[modelData.field]
            Layout.fillWidth: true
            spacing: 0
            RowLayout {
                Layout.fillWidth: true
                CText { text: qsTr("%1: %2 of %3 shown").arg(omission.modelData.field).arg(omission.modelData.returned + (omission.loaded?.items.length || 0)).arg(omission.modelData.total); color: Theme.muted; font.pixelSize: Theme.caption }
                CButton {
                    visible: !!view.client && omission.loaded?.next !== null && !/[*\[]/.test(omission.modelData.field)
                    text: qsTr("Load more"); help: qsTr("Load more of %1").arg(omission.modelData.field); quiet: true; implicitHeight: Theme.compactHeight
                    onClicked: view.loadMore(omission.modelData.field)
                }
            }
            CText { visible: !!omission.loaded; text: (omission.loaded?.items || []).map(item => typeof item === "string" ? item : item.title || item.value || JSON.stringify(item)).join("\n"); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
        }
    }
    CText { visible: !!view.pageError; text: view.pageError; color: Theme.danger; font.pixelSize: Theme.caption }
}
