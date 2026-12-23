import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

Button {
    id: control
    property bool primary: false
    property bool prominent: false
    property bool danger: false
    property bool quiet: false
    property bool alignLeft: false
    property string iconName: ""
    property string help: ""
    property bool tab: false
    property int labelGap: Theme.space2
    property bool onDark: false
    property bool spriteIcon: false
    property int iconExtent: spriteIcon ? Theme.sprite : Theme.iconSize
    readonly property bool selectedFace: primary && !prominent && !danger
    readonly property color selectedFill: down ? Theme.input : hovered ? Theme.hoverRow : Theme.selected
    readonly property bool flatFace: quiet && !tab && !selectedFace && !prominent && !danger
    readonly property color ink: Theme.original ? (flatFace && !onDark ? (enabled ? Theme.text : Theme.muted) : (enabled ? Theme.white : Theme.hint))
        : !enabled ? Theme.hint
        : prominent || danger ? Theme.brightInk : Theme.text
    Layout.minimumWidth: 0
    implicitHeight: Theme.controlHeight
    implicitWidth: Math.max(Theme.controlHeight, implicitContentWidth + leftPadding + rightPadding)
    leftPadding: Theme.space3
    rightPadding: Theme.space3
    topPadding: Theme.space1
    bottomPadding: Theme.space1
    hoverEnabled: true
    font.family: Theme.font
    font.pixelSize: Theme.body
    font.weight: Font.Normal
    Accessible.name: text || help
    Accessible.description: help !== Accessible.name ? help : ""
    CTip {
        visible: (control.hovered || control.visualFocus) && text.length > 0
        text: control.help || (label && label.truncated ? control.text : "")
    }
    background: CFrame {
        highlighted: control.visualFocus
        focusInk: control.prominent || control.danger ? Theme.brightInk : Theme.focus
        recessed: control.down
        pressedButton: control.enabled && !control.prominent && !control.danger
                       && (control.selectedFace || (control.down && !control.flatFace))
        raised: control.enabled && !control.flatFace && !control.selectedFace
        light: control.prominent && !control.danger ? Theme.edge : Theme.raised
        shade: Theme.border
        border.width: Theme.original ? (control.flatFace || control.selectedFace ? 0 : Theme.bevel)
                    : control.flatFace || control.prominent || control.danger ? 0 : Theme.hairline
        border.color: Theme.original ? Theme.black : control.selectedFace ? Theme.tileEdge : control.hovered ? Theme.borderHover : Theme.line
        color: {
            if (Theme.original && control.flatFace)
                return control.enabled && (control.hovered || control.down) ? (control.onDark ? Theme.stonePressed : control.down ? Theme.surface : Theme.raised) : Theme.transparent
            if (!control.enabled) return control.flatFace ? Theme.transparent : Theme.disabled
            if (Theme.original && control.danger) return control.hovered ? Theme.dangerBorder : Theme.danger
            if (control.danger) return control.down ? Theme.error : control.hovered ? Theme.negative : Theme.danger
            if (control.prominent) return control.down ? Theme.grassPressed : control.hovered ? Theme.grassHover : Theme.grass
            if (control.selectedFace || textured) return control.selectedFill
            if (control.flatFace) return control.down ? Theme.input : control.hovered ? Theme.hoverRow : Theme.transparent
            return control.down ? Theme.stonePressed : control.hovered ? Theme.stoneHover : Theme.stone
        }
    }
    contentItem: Item {
        implicitWidth: (control.iconName ? control.iconExtent : 0) + (control.iconName && control.text ? control.labelGap : 0) + label.implicitWidth
        implicitHeight: Math.max(Theme.iconSize, label.implicitHeight)
        Row {
            // A lone icon can extend into the padding on both sides of a compact button.
            width: control.text ? Math.min(parent.width, parent.implicitWidth) : parent.implicitWidth
            height: parent.height
            x: control.alignLeft ? 0 : (parent.width - width) / 2
            spacing: control.iconName && control.text ? control.labelGap : 0
            CIcon {
                visible: !!control.iconName && !control.spriteIcon && control.iconName !== "send"
                name: control.iconName
                color: control.ink
                width: control.iconExtent
                height: parent.height
            }
            PixelGlyph {
                visible: control.iconName === "send"
                name: "send"; ink: control.ink
                width: control.iconExtent; height: width; anchors.verticalCenter: parent.verticalCenter
            }
            CSprite {
                visible: control.spriteIcon && !!control.iconName
                sprite: visible ? control.iconName : ""
                width: control.iconExtent; height: parent.height
            }
            Text {
                id: label
                width: Math.max(0, parent.width - (control.iconName ? control.iconExtent + parent.spacing : 0))
                height: parent.height
                text: control.text
                font: control.font
                color: control.ink
                verticalAlignment: Text.AlignVCenter
                elide: Text.ElideRight
                textFormat: Text.PlainText
            }
        }
    }
}
