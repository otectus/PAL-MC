import QtQuick
import QtQuick.Controls

ToolTip {
    id: tip
    delay: Theme.tooltipDelay
    timeout: Theme.tooltipTimeout
    padding: Theme.space3
    width: Math.min(implicitWidth, Theme.compactPane, parent && parent.Window.window ? parent.Window.window.width - Theme.space5 : Theme.compactPane)
    contentItem: Text {
        text: tip.text; textFormat: Text.PlainText
        color: Theme.white; font.family: Theme.bodyFont; font.pixelSize: Theme.message
        wrapMode: Text.Wrap
    }
    background: CFrame { color: Theme.selected; light: Theme.hint; shade: Theme.black }
}
