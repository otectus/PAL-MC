pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts

ColumnLayout {
    id: appearance
    spacing: Theme.space3
    readonly property var prefs: Theme.preferences
    readonly property string cwd: App.session.cwd || ""
    readonly property bool project: Theme.atmosphere === "Project"
    component Choice: RowLayout {
        id: row
        required property string label
        required property string key
        required property var choices
        property string target: ""
        Layout.fillWidth: true
        CText { text: row.label }
        CComboBox {
            id: picker; objectName:row.target;
            model: row.choices; Accessible.name: row.label
            Layout.preferredWidth: Theme.pickerWidth; Layout.minimumWidth: 0
            currentIndex: Math.max(0,row.choices.indexOf(appearance.prefs[row.key]))
            onActivated: appearance.prefs[row.key] = currentText
        }
    }
    component Range: RowLayout {
        id: range
        required property string label
        required property string key
        required property int low
        required property int high
        property int step: 1
        Layout.fillWidth: true
        CText { text: range.label }
        CSlider {
            Layout.preferredWidth: Theme.fieldWidth; Layout.minimumWidth: 0
            from: range.low; to: range.high; stepSize: range.step
            saved: appearance.prefs[range.key]; Accessible.name: range.label
            onMoved: appearance.prefs[range.key] = Math.round(value)
        }
        CText { Layout.fillWidth: false; Layout.preferredWidth: Theme.tabHeight; text: appearance.prefs[range.key] }
    }
    CFrame {
        Layout.fillWidth: true; implicitHeight: preview.implicitHeight + Theme.space5
        color: Theme.raised
        RowLayout {
            id: preview; anchors.fill: parent; anchors.margins: Theme.space3; spacing: Theme.space3
            CSprite { sprite: "head"; Layout.preferredWidth: Theme.controlHeight; Layout.preferredHeight: Theme.controlHeight }
            ColumnLayout {
                CText { text: appearance.prefs.preset; font.family: Theme.heading; font.pixelSize: Theme.title; color: Theme.accent }
                CText { text: App.session.title || App.assistantName; font.pixelSize: Theme.message }
                CText { text: appearance.cwd || Theme.mono; font.family: Theme.mono; font.pixelSize: Theme.codeSize; color: Theme.muted; elide: Text.ElideMiddle; wrapMode: Text.NoWrap }
            }
        }
    }
    Choice { label: "Typography"; target: "typePreset"; key: Theme.original ? "originalTypography" : "typography"; choices: ["Hybrid","Classic","Modern"] }
    Choice { label: "Density"; key: "density"; choices: ["Compact","Comfortable","Spacious"] }
    Range { label: "Message text (px)"; key: "textSize"; low: 15; high: 22 }
    Range { label: "Message spacing (px)"; key: "messageGap"; low: 4; high: 32; step: 4 }
    CCheckBox { text: "Full-width conversation"; checked: !appearance.prefs[Theme.columnWidthKey]; onClicked: appearance.prefs[Theme.columnWidthKey] = checked ? 0 : 920 }
    Range { visible: !!appearance.prefs[Theme.columnWidthKey]; label: "Reading width (px)"; key: Theme.columnWidthKey; low: 850; high: 960; step: 10 }
    Choice { label: "Background"; key: Theme.original ? "originalAtmosphere" : "atmosphere"; target: "backgroundStyle"; choices: ["Solid","Textured","Landscape","Panorama","Custom","Project"] }
    Range { visible: Theme.atmosphere === "Textured"; label: "Texture (%)"; key: "texture"; low: 0; high: 100; step: 5 }
    RowLayout {
        visible: appearance.project || Theme.atmosphere === "Custom"
        CText {
            text: appearance.project ? appearance.prefs.projectImages[appearance.cwd] || appearance.cwd || "Choose a session first" : appearance.prefs.imagePath || "No image selected"
            elide: Text.ElideMiddle; wrapMode: Text.NoWrap
        }
        CButton {
            text: "Choose image"; enabled: !appearance.project || !!appearance.cwd
            onClicked: {
                const file = App.chooseImage()
                if (!file) return
                if (!appearance.project) appearance.prefs.imagePath = file
                else {
                    const images = Object.assign({},appearance.prefs.projectImages)
                    images[appearance.cwd] = file
                    appearance.prefs.projectImages = images
                }
            }
        }
    }
    CCheckBox { text: "Mascot motion"; checked: appearance.prefs.mascotMotion; onClicked: appearance.prefs.mascotMotion = checked }
    CCheckBox { text: "Play system sound when a response finishes"; checked: appearance.prefs.sounds; onClicked: appearance.prefs.sounds = checked }
    CButton {
        objectName: "appearanceReset"
        text: "Reset appearance"
        onClicked: {
            Theme.resetTheme()
            const defaults = {typography:"Hybrid",originalTypography:"Classic",originalAtmosphere:"Landscape",density:"Comfortable",texture:20,
                textSize:16,messageGap:16,columnWidth:920,originalColumnWidth:0,atmosphere:"Solid",imagePath:"",projectImages:{},mascotMotion:true,sounds:false}
            for (const key in defaults) appearance.prefs[key] = defaults[key]
        }
    }
}
