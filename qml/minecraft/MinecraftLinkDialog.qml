import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import ".."

// Scoped read-only Minecraft pack/instance link authorization dialog.
CDialog {
    id: dialog
    objectName: "mcLinkDialog"
    accessibleTitle: qsTr("Link Minecraft Pack Read-Only")
    property var appHost: typeof App !== "undefined" ? App : null
    property string errorText: ""
    property var policy: ({ remote: false, cloud: false })
    property var choices: null
    property string phones: ""
    /** A choice made by hand is not replaced by a default that arrives later. */
    property bool chosenByHand: false
    signal linkSubmitted(string targetPath, var policy)

    // The dialog asks through its own client: an answer for an earlier conversation never sets this one's default.
    property RpcClient rpc: RpcClient {}

    function openFor(sessionId, endpoint) {
        pathField.text = ""; errorText = ""; chosenByHand = false
        policy = { remote: false, cloud: false }
        rpc.endpoint = endpoint || null
        rpc.scope = sessionId + ":" + Date.now()
        rpc.call("mc.link.defaults", sessionId ? { sessionId: sessionId } : {}, value => {
            if (value.error || !value.choices) return
            dialog.choices = value.choices; dialog.phones = value.phones || ""
            if (!dialog.chosenByHand) dialog.policy = value.policy
        })
        open()
        Qt.callLater(() => pathField.forceActiveFocus())
    }

    CText {
        text: qsTr("Link Minecraft Pack or Archive")
        font.pixelSize: Theme.title
        font.weight: Font.DemiBold
        Layout.fillWidth: true
    }
    CText {
        text: qsTr("PAL only reads a linked instance, resource pack, data pack or .mrpack/.zip archive. If it is replaced on disk, PAL stops reading it until you link it again.")
        color: Theme.muted
        font.pixelSize: Theme.secondary
        wrapMode: Text.Wrap
        Layout.fillWidth: true
    }
    RowLayout {
        Layout.fillWidth: true
        spacing: Theme.space2
        CField {
            id: pathField
            objectName: "mcLinkPathField"
            Layout.fillWidth: true
            placeholderText: qsTr("/path/to/minecraft/instance or pack.mrpack")
            Accessible.name: qsTr("Minecraft pack or archive path")
        }
        CButton {
            objectName: "mcLinkChooseFolder"
            text: qsTr("Folder…")
            quiet: true
            implicitHeight: Theme.controlHeight
            onClicked: {
                if (!dialog.appHost || !dialog.appHost.chooseFolder) return
                const chosen = dialog.appHost.chooseFolder()
                if (chosen) pathField.text = chosen
            }
        }
        CButton {
            objectName: "mcLinkChooseArchive"
            text: qsTr("Archive…")
            quiet: true
            implicitHeight: Theme.controlHeight
            onClicked: {
                if (!dialog.appHost || !dialog.appHost.chooseFile) return
                const chosen = dialog.appHost.chooseFile()
                if (chosen) pathField.text = chosen
            }
        }
    }
    CText { text: qsTr("Where models may process it"); font.pixelSize: Theme.secondary; font.weight: Font.DemiBold }
    MinecraftSharing {
        objectName: "mcLinkSharing"
        pickerName: "mcLinkSharingPicker"
        Layout.fillWidth: true
        policy: dialog.policy
        choices: dialog.choices || fallback
        onChosen: policy => { dialog.chosenByHand = true; dialog.policy = policy }
    }
    CText { visible: !!dialog.phones; text: dialog.phones; color: Theme.muted; font.pixelSize: Theme.caption }
    CText {
        visible: !!dialog.errorText
        text: dialog.errorText
        color: Theme.danger
        font.pixelSize: Theme.caption
        wrapMode: Text.Wrap
        Layout.fillWidth: true
    }
    RowLayout {
        Layout.fillWidth: true
        spacing: Theme.space2
        CButton {
            objectName: "mcLinkCancel"
            text: qsTr("Cancel")
            Layout.fillWidth: true
            onClicked: dialog.close()
        }
        CButton {
            objectName: "mcLinkConfirm"
            text: qsTr("Link Read-Only")
            enabled: pathField.text.trim().length > 0
            Layout.fillWidth: true
            onClicked: {
                const target = pathField.text.trim()
                if (!target) {
                    dialog.errorText = qsTr("Choose a pack folder or .mrpack/.zip archive first.")
                    return
                }
                dialog.linkSubmitted(target, dialog.policy)
                dialog.close()
            }
        }
    }
}
