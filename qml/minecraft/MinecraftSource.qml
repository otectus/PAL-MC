import QtQuick
import QtQuick.Layouts
import ".."
import "Reports.js" as Reports

// One place a report names, with the lines around it on demand. The broker reads them from the report's own targets.
ColumnLayout {
    id: source
    property var client: null
    property string cwd: ""
    property string reportId: ""
    property var span: ({})
    property var excerpt: null
    property string error: ""
    property bool open: false
    property bool busy: false
    spacing: 0

    function toggle() {
        open = !open
        if (!open || excerpt || busy) return
        busy = true; error = ""
        client.call("mc.source", { reportId: reportId, target: span.target, path: span.path, member: span.member, line: span.line, cwd: cwd }, value => {
            source.busy = false
            if (value.error) source.error = String(value.error.message || value.error)
            else source.excerpt = value
        })
    }
    function start(folder) {
        const path = folder ? excerpt.file.replace(/\/[^/]*$/, "") : excerpt.file
        client.call("action.run", { name: "files.open", args: { path: path } }, value => { source.error = value.error ? String(value.error.message || value.error) : "" })
    }
    RowLayout {
        Layout.fillWidth: true
        spacing: Theme.space2
        CText { text: Reports.place(source.span) + (source.span.excerpt ? "\n    " + source.span.excerpt : ""); color: Theme.muted; font.pixelSize: Theme.caption; font.family: Theme.mono }
        CButton {
            objectName: "mcOpenSource"
            visible: !!source.client && !!source.reportId && !!source.span.path
            text: source.open ? qsTr("Close source") : qsTr("Open source"); help: qsTr("Show %1 here").arg(Reports.place(source.span)); quiet: true; implicitHeight: Theme.compactHeight
            onClicked: source.toggle()
        }
    }
    CText { visible: source.open && source.busy; text: qsTr("Reading…"); color: Theme.muted; font.pixelSize: Theme.caption }
    CText { objectName: "mcSourceError"; visible: source.open && !!source.error; text: source.error; color: Theme.danger; font.pixelSize: Theme.caption }
    CText { visible: source.open && !!source.excerpt?.note; text: source.excerpt?.note || ""; color: Theme.amber; font.pixelSize: Theme.caption }
    Text {
        objectName: "mcSourceLines"
        visible: source.open && (source.excerpt?.lines || []).length > 0
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        text: { const from = source.excerpt?.from || 1, lines = source.excerpt?.lines || [], width = String(from + lines.length).length; return lines.map((line, i) => (from + i === source.excerpt.line ? "▶" : " ") + String(from + i).padStart(width) + "  " + line).join("\n") }
        textFormat: Text.PlainText; wrapMode: Text.WrapAnywhere
        color: Theme.text; font.family: Theme.mono; font.pixelSize: Theme.caption
        Accessible.role: Accessible.StaticText; Accessible.name: qsTr("Source of %1").arg(Reports.place(source.span)); Accessible.description: text
    }
    RowLayout {
        visible: source.open && !!source.excerpt?.file
        spacing: Theme.space2
        CButton { objectName: "mcOpenFile"; visible: !!source.excerpt?.opens; text: qsTr("Open the file"); help: source.excerpt?.file || ""; quiet: true; implicitHeight: Theme.compactHeight; onClicked: source.start(false) }
        CButton { objectName: "mcOpenFolder"; text: qsTr("Show its folder"); help: source.excerpt?.file || ""; quiet: true; implicitHeight: Theme.compactHeight; onClicked: source.start(true) }
    }
}
