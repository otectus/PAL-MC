import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "Formatting.js" as Format

CDialog {
    id: viewer
    property string code: ""
    property string language: ""
    property string filename: ""
    property bool wrap: false
    property bool numbers: true
    readonly property var diagram: language === "mermaid" ? Format.diagram(code) : null
    readonly property var starts: {
        const indexes = [0]
        for (let i=0;i<code.length;i++) if (code[i]==="\n") indexes.push(i+1)
        return indexes
    }
    function show(source, type, file) {
        code=source; language=type; filename=file
        open()
        Qt.callLater(refresh)
    }
    function refresh() {
        if (opened) App.highlightCode(editor.textDocument,language,Theme.codeSize)
    }
    preferredWidth: Theme.pageWidth
    accessibleTitle: filename
    RowLayout {
        Layout.fillWidth:true
        CText { text:viewer.filename; font.family:Theme.mono; elide:Text.ElideMiddle; wrapMode:Text.NoWrap }
        CButton { iconName:"copy"; help:"Copy code"; onClicked:App.copy(viewer.code) }
        CButton { text:"Save"; onClicked:App.saveTextAs(viewer.filename,viewer.code) }
        CButton { iconName:"close"; help:"Close code"; quiet:true; onClicked:viewer.close() }
    }
    WorkflowGraph { visible:!!viewer.diagram; caption:"Flowchart"; nodes:viewer.diagram?.nodes||[]; edges:viewer.diagram?.edges||[] }
    RowLayout {
        Layout.fillWidth:true
        CCheckBox { text:"Wrap"; checked:viewer.wrap; onClicked:viewer.wrap=checked }
        CCheckBox { text:"Line numbers"; checked:viewer.numbers; onClicked:viewer.numbers=checked }
    }
    Rectangle {
        Layout.fillWidth:true; implicitHeight: Math.max(Theme.editorMedium,viewer.bodyLimit*.62)
        color:Theme.codeSurface; radius:Theme.radiusControl
        Flickable {
            id:view
            anchors.fill:parent; anchors.margins:Theme.space2; clip:true
            readonly property real gutter: viewer.numbers ? Theme.rowDetailHeight : 0
            contentWidth:editor.width+gutter; contentHeight:editor.height
            boundsBehavior:Flickable.StopAtBounds
            ScrollBar.vertical:CScrollBar {}
            ScrollBar.horizontal:CScrollBar {}
            TextArea {
                id:editor; objectName:"codeViewerText"; x:view.gutter; padding:0
                width:viewer.wrap ? Math.max(1,view.width-view.gutter) : Math.max(view.width-view.gutter,implicitWidth)
                height:implicitHeight; background:null; color:Theme.onDark
                text:viewer.code; textFormat:TextEdit.PlainText
                font.family:Theme.mono; font.pixelSize:Theme.codeSize
                wrapMode:viewer.wrap?TextEdit.Wrap:TextEdit.NoWrap
                selectByMouse:true; readOnly:true; Accessible.name:viewer.filename
            }
            // Materialize only line numbers in the viewport, including when a line wraps.
            Repeater {
                model: {
                    if (!viewer.numbers || !viewer.opened) return []
                    const first=editor.positionAt(0,view.contentY), last=editor.positionAt(0,view.contentY+view.height)
                    const starts=viewer.starts
                    let low=0,high=starts.length
                    while (low+1<high) { const mid=(low+high)>>1; if (starts[mid]<=first) low=mid; else high=mid }
                    const rows=[]
                    for(let i=low;i<starts.length && (starts[i]<=last || last<0) && rows.length<256;i++) rows.push(i)
                    return rows
                }
                Text {
                    required property int modelData
                    x:view.contentX; width:view.gutter-Theme.space2
                    y: { const layout=editor.height; return editor.positionToRectangle(viewer.starts[modelData]).y }
                    color:Theme.original ? Theme.hint : Theme.muted; font.family:Theme.mono; font.pixelSize:Theme.codeSize
                    horizontalAlignment:Text.AlignRight; text:String(modelData+1)
                    Rectangle { anchors.fill:parent; z:-1; color:Theme.codeSurface }
                }
            }
        }
    }
}
