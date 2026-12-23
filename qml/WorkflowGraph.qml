pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

// Nodes are projections of the broker's tasks, recipe inputs or observed checks.
// A line denotes membership or data flow. It never schedules work.
ColumnLayout {
    id: graph
    required property var nodes
    required property var edges
    property real zoom: 1
    property string caption: ""
    readonly property int cellWidth: Theme.fieldWidth + Theme.space6
    readonly property int cellHeight: Theme.editorShort
    readonly property real worldWidth: (Math.max(0,...nodes.map(n=>n.col))+1)*cellWidth
    readonly property real worldHeight: (Math.max(0,...nodes.map(n=>n.row))+1)*cellHeight
    function ink(state) {
        if (["done","passed","completed","met"].includes(state)) return Theme.success
        if (["failed","error","dropped","cancelled"].includes(state)) return Theme.danger
        if (["proposed","waiting","pending","stale"].includes(state)) return Theme.amber
        return Theme.accent
    }
    function setZoom(next) {
        const x=(view.contentX+view.width/2)/zoom, y=(view.contentY+view.height/2)/zoom
        zoom=Math.max(.5,Math.min(2,next))
        view.contentX=Math.max(0,Math.min(view.contentWidth-view.width,x*zoom-view.width/2))
        view.contentY=Math.max(0,Math.min(view.contentHeight-view.height,y*zoom-view.height/2))
    }
    Layout.fillWidth: true
    spacing: Theme.space1
    RowLayout {
        Layout.fillWidth: true
        CText { text: graph.caption; elide: Text.ElideRight; wrapMode: Text.NoWrap; color: Theme.muted }
        CButton { text:"−"; implicitHeight:Theme.compactHeight; help:"Zoom out"; enabled:graph.zoom>.5; onClicked:graph.setZoom(graph.zoom-.25) }
        CButton { text:Math.round(graph.zoom*100)+"%"; implicitHeight:Theme.compactHeight; help:"Reset zoom and position"; onClicked:{graph.setZoom(1);view.contentX=0;view.contentY=0} }
        CButton { text:"+"; implicitHeight:Theme.compactHeight; help:"Zoom in"; enabled:graph.zoom<2; onClicked:graph.setZoom(graph.zoom+.25) }
    }
    Rectangle {
        Layout.fillWidth: true; implicitHeight: Theme.editorMedium
        color: Theme.input; radius: Theme.radiusCard; border.color: Theme.line
        Flickable {
            id: view
            anchors.fill: parent; clip: true; anchors.margins: Theme.hairline
            contentWidth: Math.max(width,graph.worldWidth*graph.zoom)
            contentHeight: Math.max(height,graph.worldHeight*graph.zoom)
            boundsBehavior: Flickable.StopAtBounds
            activeFocusOnTab: true
            Accessible.name: "Workflow diagram. Drag or use arrow keys to pan."
            Keys.onPressed: event=>{
                if (![Qt.Key_Left,Qt.Key_Right,Qt.Key_Up,Qt.Key_Down].includes(event.key)) return
                contentX=Math.max(0,Math.min(contentWidth-width,contentX+((event.key===Qt.Key_Right)-(event.key===Qt.Key_Left))*Theme.space6))
                contentY=Math.max(0,Math.min(contentHeight-height,contentY+((event.key===Qt.Key_Down)-(event.key===Qt.Key_Up))*Theme.space6))
                event.accepted=true
            }
            Canvas {
                x:view.contentX; y:view.contentY; width:view.width; height:view.height
                property color gridColor: Theme.line
                onGridColorChanged:requestPaint()
                onXChanged:requestPaint()
                onYChanged:requestPaint()
                onPaint: {
                    const ctx=getContext("2d")
                    ctx.reset(); ctx.fillStyle=gridColor
                    for(let i=-x%16;i<width;i+=16) for(let j=-y%16;j<height;j+=16) ctx.fillRect(i,j,2,2)
                }
            }
            Item {
                scale: graph.zoom; transformOrigin: Item.TopLeft
                Repeater {
                    model:graph.edges
                    Item {
                        required property var modelData
                        readonly property var a: graph.nodes[modelData[0]]
                        readonly property var b: graph.nodes[modelData[1]]
                        visible: !!a && !!b
                        x: ((a?.col||0)+.5)*graph.cellWidth
                        y: ((a?.row||0)+.5)*graph.cellHeight
                        readonly property real dx: ((b?.col||0)-(a?.col||0))*graph.cellWidth
                        readonly property real dy: ((b?.row||0)-(a?.row||0))*graph.cellHeight
                        Rectangle { width:parent.dx/2; height:Theme.frame; color:Theme.error }
                        Rectangle { x:parent.dx/2; y:Math.min(0,parent.dy); width:Theme.frame; height:Math.abs(parent.dy); color:Theme.error }
                        Rectangle { x:parent.dx/2; y:parent.dy; width:parent.dx/2; height:Theme.frame; color:Theme.error }
                    }
                }
                Repeater {
                    model: graph.nodes
                    Rectangle {
                        id: node
                        required property var modelData
                        x: modelData.col*graph.cellWidth+Theme.space4
                        y: modelData.row*graph.cellHeight+Theme.space3
                        width: Theme.fieldWidth; height: graph.cellHeight-Theme.space5
                        radius: Theme.radiusChip; color: Theme.raised; border.color:graph.ink(modelData.state)
                        Column {
                            anchors.fill: parent; anchors.margins: Theme.space2; spacing: Theme.space1
                            CText { width: parent.width; text:node.modelData.label; wrapMode:Text.NoWrap; elide:Text.ElideRight }
                            CText { width: parent.width; text:node.modelData.state; color:graph.ink(node.modelData.state); font.pixelSize:Theme.caption; elide: Text.ElideRight }
                        }
                        HoverHandler { id:hover }
                        CTip { visible:hover.hovered; text:node.modelData.label }
                    }
                }
            }
        }
        Rectangle {
            visible: view.contentWidth>view.width || view.contentHeight>view.height
            anchors.bottom:parent.bottom;anchors.right:parent.right;anchors.margins:Theme.space1
            width: Theme.thumbWidth; height:Theme.tabHeight; color:Theme.sidebar; border.color:Theme.line
            Repeater {
                model:graph.nodes
                Rectangle {
                    required property var modelData
                    x:(modelData.col+.1)*graph.cellWidth*graph.zoom/view.contentWidth*parent.width
                    y:(modelData.row+.15)*graph.cellHeight*graph.zoom/view.contentHeight*parent.height
                    width:graph.cellWidth*.8*graph.zoom/view.contentWidth*parent.width
                    height:graph.cellHeight*.7*graph.zoom/view.contentHeight*parent.height
                    color:graph.ink(modelData.state);opacity:.65
                }
            }
            Rectangle {
                x:view.visibleArea.xPosition*parent.width;y:view.visibleArea.yPosition*parent.height
                width:view.visibleArea.widthRatio*parent.width;height:view.visibleArea.heightRatio*parent.height
                color:Theme.transparent;border.color:Theme.text
            }
            MouseArea {
                anchors.fill:parent
                function pan(point) {
                    view.contentX=Math.max(0,Math.min(view.contentWidth-view.width,point.x/width*view.contentWidth-view.width/2))
                    view.contentY=Math.max(0,Math.min(view.contentHeight-view.height,point.y/height*view.contentHeight-view.height/2))
                }
                onPressed:mouse=>pan(mouse)
                onPositionChanged:mouse=>{if(pressed)pan(mouse)}
            }
        }
    }
}
