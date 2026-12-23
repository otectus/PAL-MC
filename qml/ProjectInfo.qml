import QtQuick

// Scoped requests discard responses for a previously recycled project row.
Item {
    id: info
    required property string directory
    property bool detect: true
    property var identity: ({})
    property var git: ({})
    readonly property string branch: git.branch ? git.branch + (git.dirty === true ? " · modified" : git.dirty === false ? " · clean" : "") : ""
    readonly property string label: [branch,identity.loader !== "unknown" ? identity.loader : "",identity.mcVersion].filter(Boolean).join(" · ")
    readonly property bool ready: visible && !!directory && App.connected
    RpcClient { id: client; scope: info.directory + "|" + info.ready + "|" + info.detect }
    function refresh() {
        if (!ready || client.busy) return
        client.call("projects.git",{cwd:directory},result=>git=result.error ? {} : result)
        if (detect && App.state.settings?.minecraft?.enabled !== false)
            client.call("mc.detect",{path:directory},result=>identity=result.error ? {} : result)
    }
    onDirectoryChanged: { git={}; identity={}; Qt.callLater(refresh) }
    onReadyChanged: if (ready) Qt.callLater(refresh)
    Component.onCompleted: Qt.callLater(refresh)
    Timer { interval: 30000; running: info.ready; repeat: true; onTriggered: info.refresh() }
}
