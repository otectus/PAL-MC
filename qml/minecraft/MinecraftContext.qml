import QtQuick
import ".."

// Which project, module and pack a card works on, and when its answer was read. Always shown, so an answer is never
// read as being about something else.
CText {
    property string project: ""
    property string module: ""
    property string pack: ""
    property double checkedAt: 0
    visible: !!project
    text: [project + (module && module !== ":" ? " " + module : ""), pack, checkedAt > 0 ? qsTr("read at %1").arg(Qt.formatTime(new Date(checkedAt), "HH:mm:ss")) : qsTr("not read yet")].filter(Boolean).join("  ·  ")
    color: Theme.muted; font.pixelSize: Theme.caption
    Accessible.name: qsTr("Working on: %1").arg(text)
}
