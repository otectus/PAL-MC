import QtQuick

CFrame {
    property bool hovered: false
    recessed: true
    color: hovered ? (Theme.original ? Theme.selected : Theme.raised) : Theme.input
    shade: Theme.black
    light: Theme.white
    border.width: Theme.hairline
    border.color: hovered ? Theme.borderHover : Theme.border
}
