import QtQuick
import QtQuick.Layouts
import ".."

// Where models may process a linked target: three places, never a single on or off.
ColumnLayout {
    id: sharing
    property var policy: ({ remote: false, cloud: false })
    property var choices: fallback
    property string pickerName: "mcSharing"
    signal chosen(var policy)
    readonly property var fallback: [
        { id: "local", label: qsTr("This computer only"), policy: { remote: false, cloud: false }, note: qsTr("Models running on this computer may read reports from this target. Your own servers and hosted services may not.") },
        { id: "server", label: qsTr("Also your own server"), policy: { remote: true, cloud: false }, note: qsTr("Models on a server you set up yourself may read reports from this target too. Hosted services may not.") },
        { id: "hosted", label: qsTr("Also hosted services"), policy: { remote: true, cloud: true }, note: qsTr("Any model a conversation uses, including Codex, Claude and cloud APIs, may read reports from this target.") }
    ]
    readonly property int position: Math.max(0, choices.findIndex(c => c.policy.remote === !!(policy && policy.remote) && c.policy.cloud === !!(policy && policy.cloud)))
    spacing: Theme.space1
    CComboBox {
        id: picker
        objectName: sharing.pickerName
        Layout.fillWidth: true
        model: sharing.choices.map(c => c.label)
        currentIndex: sharing.position
        Accessible.name: qsTr("Where models may process this target")
        onActivated: index => {
            sharing.chosen(sharing.choices[index].policy)
            // Only the stored choice is shown; a refused change falls back to it.
            currentIndex = Qt.binding(() => sharing.position)
        }
    }
    CText { text: sharing.choices[sharing.position].note; color: Theme.muted; font.pixelSize: Theme.caption }
}
