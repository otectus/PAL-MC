import QtQuick

Rectangle {
    id: face
    property bool recessed: false
    property bool highlighted: false
    property color focusInk: Theme.focus
    property bool raised: true
    property bool pressedButton: false
    readonly property bool textured: Theme.original && pressedButton
    property bool large: false
    property color light: Theme.original ? Theme.white : Theme.tileLight
    property color shade: Theme.shadow
    color: Theme.surface
    radius: large ? Theme.radiusPanel : Theme.radiusControl
    border.width: Theme.bevel
    border.color: Theme.original ? Theme.black : Theme.line
    Loader {
        active: Theme.original && (face.raised || face.pressedButton)
        anchors.fill: parent
        anchors.margins: face.textured ? 0 : face.border.width
        sourceComponent: face.textured ? stone : relief
    }
    Component {
        id: stone
        BorderImage {
            source: Theme.art + "button-pressed.png"
            border {
                left: Theme.buttonSlice; right: Theme.buttonSlice
                top: Theme.buttonSlice; bottom: Theme.buttonSlice
            }
            horizontalTileMode: BorderImage.Repeat
            verticalTileMode: BorderImage.Repeat
            smooth: false
            Accessible.ignored: true
        }
    }
    Component {
        id: relief
        Item {
            readonly property int lip: face.large ? Theme.frame : Theme.bevel
            readonly property color upper: face.recessed ? face.shade : face.light
            readonly property color lower: face.recessed ? face.light : face.shade
            Rectangle { width: parent.width; height: parent.lip; color: parent.upper }
            Rectangle { width: parent.lip; height: parent.height; color: parent.upper }
            Rectangle { anchors.right: parent.right; width: parent.lip; height: parent.height; color: parent.lower }
            Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: parent.lip; color: parent.lower }
        }
    }
    Rectangle {
        visible: face.highlighted
        anchors.fill: parent
        z: 2
        radius: face.radius
        color: Theme.transparent
        border.width: Theme.focusWidth
        border.color: Theme.original ? Theme.black : face.focusInk
        Rectangle {
            visible: Theme.original
            anchors.fill: parent; anchors.margins: Theme.focusWidth
            color: Theme.transparent; border.width: Theme.focusWidth; border.color: Theme.white
        }
    }
}
