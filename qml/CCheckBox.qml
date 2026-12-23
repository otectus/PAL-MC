import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
CheckBox {
    id: control
    Layout.fillWidth: true
    Layout.minimumWidth: 0
    implicitWidth: Theme.pickerWidth
    implicitHeight: Math.max(Theme.compactHeight, label.implicitHeight+Theme.space2)
    spacing: Theme.space2; padding: Theme.space1
    font.family: Theme.font; font.pixelSize: Theme.body
    Accessible.name: text
    indicator: CFrame {
        x: control.leftPadding; y: (control.height-height)/2
        width: Theme.minimumTarget; height: Theme.minimumTarget; radius: Theme.radiusChip
        pressedButton: control.enabled && (control.checked || control.down)
        color: textured && control.down ? Theme.input : control.checked ? Theme.selected : control.hovered ? Theme.stoneHover : Theme.stone
        highlighted: control.visualFocus; recessed: control.down; raised: control.enabled
        border.color: control.visualFocus ? Theme.focus : control.hovered ? Theme.borderHover : control.checked ? Theme.accentText : Theme.border
        border.width: control.visualFocus ? Theme.focusWidth : Theme.hairline
        opacity: 1
        CIcon { anchors.centerIn: parent; name: "check"; visible: control.checked; color: Theme.white; width: Theme.iconSize; height: width }
    }
    contentItem: Text {
        id: label
        text: control.text; font: control.font; color: control.enabled ? Theme.text : Theme.muted
        leftPadding: control.indicator.width+control.spacing
        verticalAlignment: Text.AlignVCenter; wrapMode: Text.Wrap; textFormat: Text.PlainText
    }
}
