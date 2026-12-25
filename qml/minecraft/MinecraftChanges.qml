import QtQuick
import QtQuick.Layouts
import ".."
import "Reports.js" as Reports

// What is different since the same question was last answered in this pane.
ColumnLayout {
    id: changes
    property var query: null
    property bool open: false
    readonly property var found: Reports.changes(query?.previous?.report, query?.report)
    readonly property bool compared: !!query?.report && !!query?.previous
    visible: compared
    spacing: 0
    onFoundChanged: open = false

    function count(kind) { return found.filter(item => item.kind === kind).length }
    RowLayout {
        Layout.fillWidth: true
        CText {
            objectName: "mcChangesSummary"
            text: {
                const since = changes.query?.previous ? Qt.formatTime(new Date(changes.query.previous.at), "HH:mm:ss") : ""
                if (!changes.found.length) return qsTr("Nothing changed since %1.").arg(since)
                const parts = [changes.count("new") ? qsTr("%1 new").arg(changes.count("new")) : "", changes.count("gone") ? qsTr("%1 gone").arg(changes.count("gone")) : "", changes.count("changed") ? qsTr("%1 changed").arg(changes.count("changed")) : ""]
                return qsTr("Since %1: %2").arg(since).arg(parts.filter(Boolean).join(", "))
            }
            color: changes.found.length ? Theme.accentText : Theme.muted; font.pixelSize: Theme.caption
        }
        CButton {
            objectName: "mcCompareButton"
            visible: changes.found.length > 0
            text: changes.open ? qsTr("Hide comparison") : qsTr("Compare"); help: qsTr("What changed since the last answer to this question"); quiet: true; implicitHeight: Theme.compactHeight
            onClicked: changes.open = !changes.open
        }
    }
    CText {
        objectName: "mcChangesList"
        visible: changes.open
        text: changes.found.slice(0, 60).map(item => (item.kind === "new" ? "+ " : item.kind === "gone" ? "− " : "~ ") + item.text).join("\n") + (changes.found.length > 60 ? "\n" + qsTr("and %1 more").arg(changes.found.length - 60) : "")
        color: Theme.text; font.pixelSize: Theme.caption; font.family: Theme.mono
    }
}
