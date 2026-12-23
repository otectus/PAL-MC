import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
TextField {
    id: control
    implicitHeight: Theme.controlHeight
    implicitWidth: Theme.fieldWidth
    Layout.minimumWidth: 0
    color: enabled ? Theme.white : Theme.hint
    placeholderTextColor: Theme.hint
    selectionColor: Theme.selectionFill
    selectedTextColor: Theme.selectionInk
    font.family: Theme.font
    font.pixelSize: Theme.body
    leftPadding: Theme.space3
    rightPadding: Theme.space3
    selectByMouse: true
    // What is stored. Text being typed outlives the state updates in between: only a stored value that really changes replaces it.
    property string saved: ""
    onSavedChanged: text = saved
    background: CSlot { highlighted: control.activeFocus; hovered: control.hovered }
}
