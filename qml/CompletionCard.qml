import QtQuick
import QtQuick.Layouts

ColumnLayout {
    id: card
    property var completion: ({})
    readonly property bool failed: completion.kind === "failed"
    spacing: Theme.space2
    SessionIdentity {
        objectName: "completionRequester"
        Layout.fillWidth: true
        provider: card.completion.provider || ""
        sessionId: card.completion.sessionId || ""
        title: card.completion.title || "Conversation"
        cwd: card.completion.cwd || ""
    }
    CText {
        objectName: "completionFailedBadge"
        visible: card.failed
        text: "Turn or check failed — review details"
        color: Theme.danger
        font.pixelSize: Theme.caption
        font.weight: Font.DemiBold
    }
    RowLayout {
        Layout.fillWidth: true
        CButton {
            objectName: "completionOpen"; Layout.fillWidth: true
            text: card.failed ? "Open details" : "Open conversation"; prominent: !card.failed; danger: card.failed
            onClicked: App.openCompletion(card.completion.id)
        }
        CButton {
            objectName: "completionDismiss"; text: "Dismiss"
            onClicked: App.rpc("completion.dismiss", {id:card.completion.id})
        }
    }
    MessageCard {
        Layout.fillWidth: true
        message: card.completion.message || ({id:"",role:"assistant",text:""})
        directory: card.completion.cwd || ""
    }
}
