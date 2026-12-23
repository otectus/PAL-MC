import QtQuick

// Integer cells on a 16-unit grid. Snap both sides of each stroke to device pixels.
Canvas {
    id: glyph
    required property string name
    property color ink: Theme.muted
    property color detail: ink
    property real ratio: Screen.devicePixelRatio
    onInkChanged: requestPaint()
    onDetailChanged: requestPaint()
    onNameChanged: requestPaint()
    onRatioChanged: requestPaint()
    antialiasing: false
    smooth: false
    Accessible.ignored: true
    onPaint: {
        const ctx = getContext("2d")
        ctx.reset()
        const unit = Math.min(width, height)/16
        const snap = n => Math.round(n*unit*ratio)/ratio
        function bar(x,y,w,h,c) {
            ctx.fillStyle = c || ink
            ctx.fillRect(snap(x),snap(y),snap(x+w)-snap(x),snap(y+h)-snap(y))
        }
        function box(x,y,w,h) {
            bar(x+1,y,w-2,1,Qt.lighter(ink,1.12))
            bar(x,y+1,1,h-2)
            bar(x+w-1,y+1,1,h-2)
            bar(x+1,y+h-1,w-2,1)
        }
        switch (name) {
        case "sidebar": case "workbench":
            box(0,1,16,14); bar(name==="sidebar"?5:10,2,1,12); bar(name==="sidebar"?2:12,3,2,1); break
        case "chat":
            box(1,2,14,11); bar(3,12,1,3);bar(4,13,1,1)
            bar(4,5,8,2,detail);bar(4,9,5,1,detail);break
        case "sessions":
            box(1,4,11,11);bar(4,1,10,1);bar(14,2,1,10)
            bar(4,7,5,1,detail);bar(4,10,4,1,detail);break
        case "projects":
            box(1,4,14,10);bar(2,2,5,2,detail);bar(7,3,1,1,detail);bar(2,7,12,1,detail);break
        case "desktop":
            box(1,2,14,10);bar(7,12,2,2);bar(4,14,8,1)
            bar(3,4,5,1,detail);bar(3,5,1,2,detail);break
        case "settings":
            for (let i=0;i<3;i++) {bar(1,3+i*5,14,1);bar(i===1?9:4,2+i*5,3,3,detail)}
            break
        case "workflow":
            box(1,1,6,6);box(9,9,6,6);bar(3,7,1,5,detail);bar(4,11,5,1,detail)
            bar(7,3,5,1,detail);bar(11,4,1,5,detail);break
        case "send":
            bar(7,2,2,13)
            for (let j=1;j<6;j++) {bar(7-j,2+j,1,2);bar(8+j,2+j,1,2)}
            break
        }
    }
}
