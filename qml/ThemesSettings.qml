pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts

ColumnLayout {
    id: themes
    spacing: Theme.space3
    readonly property var prefs: Theme.preferences
    RowLayout {
        Layout.fillWidth: true
        CText { text: qsTr("Active theme") }
        CComboBox {
            objectName: "themePreset"
            Accessible.name: qsTr("Active theme")
            Layout.preferredWidth: Theme.pickerWidth; Layout.minimumWidth: 0
            model: Theme.presets
            currentIndex: Math.max(0, model.indexOf(themes.prefs.preset))
            onActivated: themes.prefs.preset = currentText
        }
    }
    GridLayout {
        id: gallery
        Layout.fillWidth: true
        columns: themes.width >= Theme.compactPane ? 2 : 1
        columnSpacing: Theme.space2; rowSpacing: Theme.space2
        Repeater {
            model: Theme.presets
            CButton {
                id: tile
                required property string modelData
                objectName: "theme_" + modelData
                readonly property var sample: Theme.paletteFor(modelData)
                Layout.fillWidth: true; Layout.preferredWidth: 1
                implicitHeight: Theme.rowDetailHeight
                primary: themes.prefs.preset === modelData
                Accessible.role: Accessible.RadioButton
                Accessible.checked: primary
                Accessible.name: modelData
                help: modelData === "Original" ? qsTr("Original PAL for Minecraft with inventory panels, pixel type and the dusk landscape") : ""
                onClicked: themes.prefs.preset = modelData
                background: CFrame {
                    raised: false
                    pressedButton: tile.primary
                    color: textured ? tile.selectedFill : tile.down ? tile.sample.input : tile.sample.surface
                    border.width: tile.primary || tile.visualFocus ? Theme.focusWidth : Theme.hairline
                    border.color: tile.primary ? tile.sample.accent : tile.hovered ? Theme.borderHover : Theme.line
                    highlighted: tile.visualFocus
                    focusInk: tile.sample.text
                }
                contentItem: RowLayout {
                    spacing: Theme.space2
                    Rectangle {
                        Layout.preferredWidth: Theme.controlHeight; Layout.preferredHeight: Theme.compactHeight
                        color: tile.sample.transcript; border.color: tile.sample.line
                        Rectangle {
                            height:parent.height; width:Theme.space3; color:tile.sample.sidebar
                            Rectangle { y:Theme.space1; width:parent.width; height:Theme.space2; color:tile.sample.selected }
                        }
                        Rectangle { x:Theme.space4; y:Theme.space2; width:Theme.space3; height:Theme.space1; color:tile.sample.cyan }
                        Rectangle { x:Theme.space4; y:Theme.space4; width:Theme.space2; height:Theme.space1; color:tile.sample.onDark }
                    }
                    Text {
                        Layout.fillWidth: true; Layout.minimumWidth: 0
                        text: tile.modelData; elide: Text.ElideRight
                        color: tile.down || tile.background.textured ? tile.sample.white : tile.sample.text
                        font.family: tile.modelData === "Original" ? Theme.pixel : Theme.sans
                        font.pixelSize: tile.modelData === "Original" ? Theme.originalLabel : Theme.themeLabel
                        font.weight: tile.primary ? Font.DemiBold : Font.Normal
                    }
                    CIcon {
                        visible: tile.primary
                        name: "check"
                        color: tile.down || tile.background.textured ? tile.sample.white : tile.sample.accent
                    }
                }
            }
        }
    }
    CText {
        text: qsTr("Original brings back the gray inventory panels, pixel lettering and dusk landscape. Change its font and background independently in Appearance.")
        font.pixelSize: Theme.secondary; color: Theme.muted
    }
    RowLayout {
        Layout.fillWidth: true
        CText { text: qsTr("Accent") }
        CComboBox {
            objectName: "themeAccent"; Accessible.name: qsTr("Accent")
            Layout.preferredWidth: Theme.pickerWidth; Layout.minimumWidth: 0
            model: Theme.accents
            currentIndex: Math.max(0,model.indexOf(themes.prefs.accent))
            onActivated: themes.prefs.accent = currentText
        }
    }
    RowLayout {
        Layout.fillWidth: true
        CText { text: qsTr("Saturation") }
        CSlider {
            objectName: "themeSaturation"; Accessible.name: qsTr("Saturation")
            Layout.preferredWidth: Theme.fieldWidth; Layout.minimumWidth: 0
            from: 0; to: 100; stepSize: 5
            saved: themes.prefs.saturation
            onMoved: themes.prefs.saturation = Math.round(value)
        }
        CText { Layout.fillWidth: false; text: themes.prefs.saturation + "%" }
    }
    CButton {
        objectName: "themeReset"; text: qsTr("Reset theme")
        onClicked: Theme.resetTheme()
    }
}
