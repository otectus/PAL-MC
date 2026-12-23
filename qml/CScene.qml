import QtQuick

Rectangle {
    id: scene
    property bool dimmed: false
    readonly property string mode: Theme.atmosphere
    readonly property alias panning: panorama.running
    readonly property string path: mode === "Project" ? Theme.preferences.projectImages[App.session.cwd || ""] || "" : Theme.preferences.imagePath
    color: Theme.original && mode !== "Solid" ? Theme.sky : Theme.surface
    clip: true
    Image {
        id: backdrop
        visible: source != ""
        readonly property bool cabin: Theme.original && scene.mode === "Landscape"
        height: cabin ? width / 2 : parent.height
        width: cabin ? Math.max(parent.width,parent.height*2) : scene.mode === "Panorama" ? Math.max(parent.width * 1.25, parent.height * 2) : parent.width
        anchors.verticalCenter: parent.verticalCenter
        transform: Translate { x: backdrop.cabin ? Math.round(Math.min(0, Math.max(scene.width - backdrop.width, scene.width * .9 - backdrop.width * .8))) : 0 }
        fillMode: Image.PreserveAspectCrop
        source: ["Landscape","Panorama"].includes(scene.mode) ? Theme.art+"overworld-dusk.png"
              : ["Custom","Project"].includes(scene.mode) && scene.path ? "file://" + scene.path.split("/").map(encodeURIComponent).join("/") : ""
        asynchronous: true
        opacity: Theme.original ? (scene.dimmed ? .49 : .92) : scene.dimmed ? .13 : .26
        Accessible.ignored: true
        SequentialAnimation on x {
            id: panorama
            running: scene.mode === "Panorama" && !Theme.reducedMotion && scene.visible
            loops: Animation.Infinite
            NumberAnimation { to: scene.width - backdrop.width; duration: Theme.panoramaDuration }
            NumberAnimation { to: 0; duration: Theme.panoramaDuration }
            onRunningChanged: if (!running) backdrop.x = 0
        }
    }
    Canvas {
        anchors.fill: parent
        visible: scene.mode === "Textured"
        opacity: Theme.preferences.texture / 500
        onVisibleChanged: requestPaint()
        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            ctx.fillStyle = Theme.muted
            for (let x=0;x<width;x+=8) for (let y=0;y<height;y+=8)
                if (((x*31+y*67) ^ (x*y))%37 < 6) ctx.fillRect(x,y,4,4)
        }
    }
}
