import QtQuick
import QtQuick.Controls
Slider {
    id: control
    implicitHeight: Theme.compactHeight
    implicitWidth: Theme.fieldWidth
    padding: Theme.space2
    // What is stored. It is shown when it really changes and the handle is not being moved: a state update between pressing
    // and releasing would otherwise put the handle back, and the old value would be saved.
    property real saved: NaN
    function follow() { if (!isNaN(saved) && !pressed) value = saved }
    onSavedChanged: follow()
    background: Rectangle {
        x: control.leftPadding; y: (control.height-height)/2
        width: control.availableWidth; height: Theme.space1; radius: Theme.radiusChip; color: Theme.border
        Rectangle {
            height: parent.height; width: parent.width * control.position
            x: control.mirrored ? parent.width-width : 0
            color: control.enabled ? Theme.accent : Theme.disabled
            radius: parent.radius
        }
    }
    handle: CFrame {
        x: control.leftPadding + control.visualPosition*(control.availableWidth-width)
        y: (control.height-height)/2
        width: Theme.iconSmall; height: Theme.iconSize
        highlighted: control.visualFocus; focusInk: Theme.brightInk
        color: !control.enabled ? Theme.disabled : control.pressed ? Theme.grassPressed : control.hovered ? Theme.grassHover : Theme.grass
        border.color: Theme.surface
    }
}
