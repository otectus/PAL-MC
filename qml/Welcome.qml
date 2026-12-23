import QtQuick
import QtQuick.Layouts

Item {
    id: hero
    signal createRequested()
    signal providersRequested()
    property alias newSession: startButton
    signal projectRequested(string cwd)
    property var recent: []
    RpcClient { id: projectRpc; scope: hero.visible }
    readonly property bool ready: visible && App.connected
    onReadyChanged: if (ready) Qt.callLater(refresh)
    Component.onCompleted: if (ready) refresh()
    function refresh() {
        if (!ready || projectRpc.busy) return
        projectRpc.call("projects.list",{},reply=>recent=(reply.projects||[]).slice(0,3))
    }
    CFrame {
        visible: Theme.original
        anchors.fill: welcomeItems; anchors.margins: -Theme.space3
    }
    Column {
        id: welcomeItems
        spacing: Theme.space3
        anchors.centerIn: parent
        width: Math.min(hero.width-Theme.space5,Theme.heroButtonWidth)
        Image {
            objectName: "emptyChatAvatar"
            anchors.horizontalCenter: parent.horizontalCenter
            visible: height>0
            height: Math.max(0,Math.min(Theme.worldHeight,hero.height - Theme.editorMedium - (recentProjects.visible ? recentProjects.height : 0)))
            width: height
            source: Theme.art + "pal-robot.png"
            mipmap: true; fillMode: Image.PreserveAspectFit
            Accessible.role: Accessible.Graphic
            Accessible.name: App.assistantName
        }
        Text {
            width: parent.width; text: qsTr("Start a conversation"); color: Theme.text
            font.family: Theme.heading; font.pixelSize: Theme.display
            horizontalAlignment: Text.AlignHCenter
            Accessible.role: Accessible.Heading
        }
        CButton {
            id: startButton; objectName: "welcomeNewSession"
            width: parent.width; enabled: App.connected
            text: qsTr("New session"); iconName: "plus"; prominent: true
            help: enabled ? qsTr("Choose a provider and a project") : qsTr("Reconnect to start a session")
            onClicked: hero.createRequested()
        }
        CButton {
            objectName: "welcomeProviders"; width: parent.width
            text: qsTr("Provider settings")
            onClicked: hero.providersRequested()
        }
        Column {
            id: recentProjects
            visible: hero.recent.length>0 && hero.height>Theme.compactPane
            width: parent.width; spacing: Theme.space1
            CText { text: "Recent projects"; color: Theme.muted; font.pixelSize: Theme.secondary }
            Repeater {
                model: hero.recent
                CButton {
                    required property var modelData
                    width: recentProjects.width; quiet: true; alignLeft: true
                    text: modelData.name || modelData.cwd; iconName: "projects"
                    help: "New session in " + modelData.cwd
                    onClicked: hero.projectRequested(modelData.cwd)
                }
            }
        }
    }
}
