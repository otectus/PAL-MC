import QtQuick
import QtQuick.Layouts
import ".."

// What PAL keeps about Minecraft files on this computer, and emptying the part that is worked out again by itself.
ColumnLayout {
    id: storage
    property bool active: true
    property var endpoint: null
    property var status: null
    property string problem: ""
    spacing: Theme.space1
    function size(bytes) { return bytes >= 1073741824 ? qsTr("%1 GB").arg((bytes / 1073741824).toFixed(1)) : bytes >= 1048576 ? qsTr("%1 MB").arg(Math.round(bytes / 1048576)) : qsTr("%1 KB").arg(Math.round((bytes || 0) / 1024)) }
    function load() {
        if (!active || !visible) return
        rpc.call("mc.status", {}, value => { storage.problem = value.error ? String(value.error.message || value.error) : ""; if (!value.error) storage.status = value })
    }
    onActiveChanged: { if (!active) status = null; load() }
    onVisibleChanged: load()
    Component.onCompleted: load()
    RpcClient { id: rpc; endpoint: storage.endpoint }
    CText {
        objectName: "mcStorageText"
        visible: storage.active && !!storage.status
        text: storage.status ? qsTr("The index remembers %1 JAR files and uses %2. Recorded builds: %3, using %4 with PAL’s own Gradle files.").arg(storage.status.cachedJars).arg(storage.size(storage.status.indexBytes)).arg(storage.status.builds?.receipts || 0).arg(storage.size(storage.status.builds?.bytes))
            + (storage.status.cleanup?.pending ? " " + qsTr("%1 removals are still to be finished. PAL tries again by itself.").arg(storage.status.cleanup.pending) : "") : ""
        color: Theme.muted; font.pixelSize: Theme.caption; wrapMode: Text.Wrap; Layout.fillWidth: true
    }
    CText { visible: !!storage.problem; text: storage.problem; color: Theme.danger; font.pixelSize: Theme.caption; wrapMode: Text.Wrap; Layout.fillWidth: true }
    CButton {
        objectName: "mcStorageClear"
        visible: storage.active && !!storage.status
        text: qsTr("Empty the index"); help: qsTr("The next check reads the files again. Links, builds and marks stay."); quiet: true; implicitHeight: Theme.compactHeight
        enabled: !rpc.busy && !!storage.status && storage.status.cachedJars > 0
        onClicked: rpc.call("mc.invalidate", {}, value => { if (value.error) storage.problem = String(value.error.message || value.error); else storage.load() })
    }
}
