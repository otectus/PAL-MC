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
    property string sessionProvider: ""
    property string sessionModel: ""
    property string errorText: ""
    signal linkSubmitted(string targetPath, bool allowCloud)

    function defaultCloudAllowed() {
        const p = String(sessionProvider || "")
        if (p === "codex" || p === "claude" || p === "antigravity") return true
        if (p === "ollama") return /(?::cloud|-cloud)$/i.test(String(sessionModel || ""))
        if (p && p !== "compatible") return true
        return false
    }

    function openWithDefaults(provider, model) {
        sessionProvider = provider || ""
        sessionModel = model || ""
        pathField.text = ""
        allowCloudBox.checked = defaultCloudAllowed()
        errorText = ""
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
        text: qsTr("PAL for Minecraft mounts linked instances, resource packs, data packs, and .mrpack/.zip archives strictly read-only and pins their filesystem identity (dev, ino).")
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
    CCheckBox {
        id: allowCloudBox
        objectName: "mcLinkAllowCloud"
        text: qsTr("Allow hosted / cloud AI providers to read parity & resource metadata from this link")
        Layout.fillWidth: true
    }
    CText {
        text: allowCloudBox.checked
            ? qsTr("Defaults to your active hosted session trust. Clear this box to keep this link local-only.")
            : qsTr("Local-only: hosted providers (Codex, Claude, AntiGravity, cloud APIs) will be blocked from reading this link.")
        color: allowCloudBox.checked ? Theme.muted : Theme.amber
        font.pixelSize: Theme.caption
        wrapMode: Text.Wrap
        Layout.fillWidth: true
    }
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
                dialog.linkSubmitted(target, allowCloudBox.checked)
                dialog.close()
            }
        }
    }
}
