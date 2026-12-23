import QtQuick
import QtQuick.Controls
SpinBox {
    id: control
    implicitWidth: Theme.fieldMedium; implicitHeight: Theme.controlHeight
    leftPadding: Theme.fieldActionInset; rightPadding: Theme.fieldActionInset; editable: true
    font.family: Theme.font; font.pixelSize: Theme.body
    // What is stored. A number being chosen outlives the state updates in between: only a stored value that really changes replaces it.
    property int saved: -1
    onSavedChanged: value = saved
    background: CSlot { highlighted: control.activeFocus; hovered: control.hovered }
    contentItem: TextInput {
        text: control.textFromValue(control.value,control.locale)
        font: control.font; color: Theme.white; selectionColor: Theme.selectionFill; selectedTextColor: Theme.selectionInk
        horizontalAlignment: Qt.AlignHCenter; verticalAlignment: Qt.AlignVCenter
        readOnly: !control.editable; validator: control.validator; selectByMouse: true
        inputMethodHints: Qt.ImhDigitsOnly
    }
    down.indicator: CFrame {
        x: Theme.focusWidth; y: Theme.focusWidth; width: Theme.compactHeight; height: control.height-Theme.space1; radius: Theme.radiusChip
        raised: enabled; recessed: control.down.pressed; color: !enabled ? Theme.disabled : control.down.hovered ? Theme.stoneHover : Theme.stone
        Text { anchors.centerIn: parent; text: "−"; color: control.down.indicator.enabled ? Theme.white : Theme.hint; font.family: Theme.font; font.pixelSize: Theme.glyph }
    }
    up.indicator: CFrame {
        x: control.width-width-Theme.focusWidth; y: Theme.focusWidth; width: Theme.compactHeight; height: control.height-Theme.space1; radius: Theme.radiusChip
        raised: enabled; recessed: control.up.pressed; color: !enabled ? Theme.disabled : control.up.hovered ? Theme.stoneHover : Theme.stone
        Text { anchors.centerIn: parent; text: "+"; color: control.up.indicator.enabled ? Theme.white : Theme.hint; font.family: Theme.font; font.pixelSize: Theme.glyph }
    }
}
