import QtQuick

CButton {
    id: toggle
    required property bool paneOpen
    implicitWidth: Theme.panelTarget
    implicitHeight: Theme.panelTarget
    leftPadding: 0; rightPadding: 0
    quiet: true
    primary: Theme.original && paneOpen
    onDark: Theme.original && iconName === "workbench"
    Accessible.expanded: paneOpen
    contentItem: Item {
        PixelGlyph {
            anchors.centerIn: parent
            width: Theme.iconSmall; height: width
            name: toggle.iconName
            ink: Theme.original ? toggle.ink : toggle.hovered || toggle.visualFocus ? Theme.text : Theme.muted
        }
    }
}
