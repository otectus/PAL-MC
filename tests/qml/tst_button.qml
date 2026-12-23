import QtQuick
import QtTest
import "../../qml" as PAL

Rectangle {
    id: scene
    width: 400
    height: 200
    color: "black"

    Component {
        id: action
        PAL.CButton {
            quiet: true
            background: Rectangle { color: "blue" }
        }
    }

    Component { id: standard; PAL.CButton { text: "Action" } }
    Component { id: panel; PAL.PaneToggle { paneOpen: true; iconName: "sidebar" } }
    Component { id: destination; PAL.SidebarTab { label: "Chat"; iconName: "chat"; primary: true } }

    TestCase {
        name: "IconButton"
        when: windowShown

        function test_pressedTexture_data() {
            return [
                { tag: "pin", factory: standard, props: { primary: true, iconName: "star", text: "", width: 32 } },
                { tag: "panel", factory: panel, props: {} },
                { tag: "destination", factory: destination, props: { width: 180 } },
                { tag: "tab", factory: standard, props: { tab: true, primary: true, width: 180 } }
            ]
        }

        function test_pressedTexture(data) {
            const previous = PAL.Theme.preferences.preset
            try {
                PAL.Theme.preferences.preset = "Original"
                const button = createTemporaryObject(data.factory, scene, data.props)
                verify(button)
                mouseMove(scene, scene.width - 1, scene.height - 1)
                scene.forceActiveFocus()
                tryCompare(button.background, "textured", true)
                verify(waitForRendering(button))
                // QtTest crops the grab to logical dimensions even when it returns device pixels.
                const shot = grabImage(scene)
                const scale = scene.Screen.devicePixelRatio
                const w = Math.round(button.width * scale), h = Math.round(button.height * scale)
                const x = Math.floor(w / 2), y = Math.floor(h / 2)
                const lip = Math.floor(3 * scale)
                verify(shot.red(lip, y) < shot.red(w - 1 - lip, y), "Left edge is recessed")
                verify(shot.red(x, lip) < shot.red(x, h - 1 - lip), "Top edge is recessed")
                compare(shot.red(lip, y), shot.green(lip, y), "Neutral left edge")
                compare(shot.red(x, h - 1 - lip), shot.green(x, h - 1 - lip), "Neutral lower edge")
                const shades = new Set()
                const inset = Math.ceil(PAL.Theme.buttonSlice * scale)
                for (let i = inset; i < w - inset; ++i)
                    shades.add(shot.red(i, inset + 1))
                verify(shades.size >= 2, "The button face has a stone texture")
                button.forceActiveFocus(Qt.TabFocusReason)
                tryCompare(button.background, "highlighted", true)
                PAL.Theme.preferences.preset = "Deepslate"
                tryCompare(button.background, "textured", false)
                PAL.Theme.preferences.preset = "Original"
                if (data.factory === panel) button.paneOpen = false
                else button.primary = false
                tryCompare(button.background, "textured", false)
            } finally {
                PAL.Theme.preferences.preset = previous
            }
        }

        function test_states() {
            const button = createTemporaryObject(standard, scene)
            verify(button)
            mouseMove(scene, scene.width - 1, scene.height - 1)
            tryCompare(button.background, "color", PAL.Theme.stone)
            mouseMove(button, 10, 10)
            tryCompare(button.background, "color", PAL.Theme.stoneHover)
            const before = button.contentItem.y
            mousePress(button, 10, 10)
            compare(button.background.recessed, true)
            compare(button.contentItem.y, before)
            mouseRelease(button, 10, 10)
            compare(button.contentItem.y, before)
            button.prominent = true
            compare(button.background.color, PAL.Theme.grassHover)
            compare(button.background.focusInk, PAL.Theme.brightInk)
            button.prominent = false
            compare(button.background.focusInk, PAL.Theme.focus)
            button.primary = true
            scene.forceActiveFocus()
            button.forceActiveFocus(Qt.TabFocusReason)
            tryCompare(button.background, "highlighted", true)
            compare(button.background.color, PAL.Theme.hoverRow)
            mouseMove(scene, scene.width - 1, scene.height - 1)
            tryCompare(button.background, "color", PAL.Theme.selected)
            button.enabled = false
            compare(button.background.raised, false)
            compare(button.background.color, PAL.Theme.disabled)
            compare(button.ink, PAL.Theme.hint)
        }

        function test_centeredArtwork_data() {
            return [
                { tag: "compact copy", icon: "copy", size: PAL.Theme.compactHeight },
                { tag: "pin star", icon: "star", size: PAL.Theme.compactHeight },
                { tag: "compact menu", icon: "more", size: PAL.Theme.compactHeight },
                { tag: "standard menu", icon: "more", size: PAL.Theme.controlHeight }
            ]
        }

        function test_centeredArtwork(data) {
            const button = createTemporaryObject(action, scene, { iconName: data.icon, width: data.size, height: data.size })
            verify(button)
            verify(waitForRendering(button))
            // The software canvas can finish one frame after the button itself.
            let side, left, right, top, bottom
            tryVerify(() => {
                const image = grabImage(scene)
                side = 0
                while (side < image.width && image.blue(side, 0) > 128) ++side
                if (side === 0 || side === image.width) return false
                left = top = side
                right = bottom = -1
                for (let y = 0; y < side; ++y) {
                    for (let x = 0; x < side; ++x) {
                        if (image.blue(x, y) > 200 && image.red(x, y) < 64) continue
                        left = Math.min(left, x)
                        right = Math.max(right, x)
                        top = Math.min(top, y)
                        bottom = Math.max(bottom, y)
                    }
                }
                return right >= left
            }, 1000, "Icon is visible")
            fuzzyCompare((left + right + 1) / 2, side / 2, 1, "Horizontal icon center")
            fuzzyCompare((top + bottom + 1) / 2, side / 2, 1, "Vertical icon center")
        }
    }
}
