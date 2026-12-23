import QtQuick
import QtQuick.Layouts

CButton {
    id: destination
    required property string label
    property bool iconOnly: false
    property bool horizontal: false
    Layout.fillWidth: true
    readonly property bool inverse: Theme.original && (primary || hovered || down)
    implicitHeight: horizontal ? Theme.tabHeight : Theme.navHeight
    font.pixelSize: horizontal ? (Theme.originalType ? Theme.secondary : Theme.body) : Theme.navSize
    leftPadding: iconOnly ? 0 : horizontal ? Theme.space1 : Theme.space3
    rightPadding: leftPadding
    quiet: true
    text: iconOnly ? "" : label
    help: iconOnly ? label : ""
    Accessible.name: label
    Accessible.role: Accessible.PageTab
    Accessible.selected: primary
    Accessible.onPressAction: if (enabled) click()
    background: CFrame {
        raised: false
        pressedButton: destination.primary || destination.down
        border.width: Theme.original ? 0 : Theme.hairline
        radius: Theme.radiusChip
        antialiasing: false
        color: textured ? destination.selectedFill : destination.down ? Theme.input : destination.primary ? Theme.selected
             : destination.hovered ? Theme.hoverRow : Theme.original && destination.horizontal ? Theme.sidebar : Theme.transparent
        border.color: destination.primary ? destination.hovered ? Theme.accent : Theme.tileEdge : Theme.transparent
        highlighted: destination.visualFocus
        Rectangle {
            visible: !Theme.original && destination.primary
            x: Theme.frame; y: Theme.hairline
            height: Theme.hairline; width: parent.width - 2*x
            color: Theme.tileLight
        }
    }
    contentItem: RowLayout {
        spacing: destination.horizontal ? Theme.space1 : Theme.space3
        CIcon {
            visible: destination.tab && !!name
            name: destination.iconName
            color: destination.inverse ? Theme.white : destination.primary ? Theme.accent : Theme.muted
            Layout.alignment: Qt.AlignCenter
        }
        CSprite {
            visible: Theme.original && !destination.tab
            sprite: visible ? destination.iconName : ""
            Layout.alignment: Qt.AlignCenter
            Layout.preferredWidth: destination.horizontal ? Theme.minimumTarget : Theme.navIcon
            Layout.preferredHeight: Layout.preferredWidth
        }
        PixelGlyph {
            visible: !Theme.original && !destination.tab && !!name
            Layout.alignment: Qt.AlignCenter
            Layout.preferredWidth: Theme.navIcon; Layout.preferredHeight: Theme.navIcon
            name: destination.iconName
            ink: destination.primary ? Theme.accent : Theme.muted
            detail: destination.primary ? Theme.accent : [Theme.muted,Theme.muted,Theme.copper,Theme.accent,Theme.muted,Theme.error][["chat","sessions","projects","desktop","settings","workflow"].indexOf(name)] || Theme.muted
        }
        Text {
            visible: !destination.iconOnly; Layout.fillWidth: true
            text: destination.label; font.family: Theme.font; font.pixelSize: destination.font.pixelSize
            horizontalAlignment: !destination.iconName ? Text.AlignHCenter : Text.AlignLeft
            font.weight: destination.primary ? Font.DemiBold : Font.Medium
            color: destination.inverse ? Theme.white : Theme.original || destination.primary || destination.hovered ? Theme.text : Theme.muted
            elide: Text.ElideRight
        }
    }
}
