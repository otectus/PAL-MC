pragma Singleton
import QtQuick
import QtCore
import "Appearance.js" as Style
// Shared colour, type, spacing and shape for every PAL for Minecraft surface.
// tests/qml-tokens.test.ts exercises contrast on semantic foreground and surface pairs.
QtObject {
    id: theme
    readonly property var defaultPalette: ({
        recent: "#293440",
        tileEdge: "#41676B",
        tileLight: "#365054",
        faint: "#87919F",
        copper: "#C89468",
        error: "#D77770",
        brightInk: "#101216",
        background: "#101216",
        sidebar: "#171A20",
        surface: "#14171C",
        raised: "#20242B",
        input: "#101216",
        selected: "#22383D",
        codeSurface: "#101216",
        codeKeyword: "#D19E77",
        userBubble: "#195336",
        userInk: "#FFFFFF",
        userLink: "#AEF3FF",
        userCode: "#FFE6A1",
        userSnippet: "#0B3624",
        replyBubble: "#EDF0F2",
        replyInk: "#000000",
        replyLink: "#005B70",
        replyCode: "#28384B",
        replySnippet: "#D3DDE3",
        nameplate: "#CE080B0E",
        avatarEdge: "#754F626E",
        playerName: "#FFDA65",
        assistantName: "#68EBF1",
        approvalSurface: "#30271D",
        questionSurface: "#1B2B33",
        warningSurface: "#30271D",
        dangerSurface: "#342125",
        questionBadge: "#203039",
        permissionBadge: "#33291F",
        overlayScrim: "#a6000000",
        line: "#343A43",
        subtle: "#343A43",
        userBubbleBorder: "#36404B",
        border: "#747F8F",
        borderHover: "#91A0AE",
        borderStrong: "#A5ADB8",
        primaryBorder: "#70C5CA",
        dangerBorder: "#DF807A",
        warningBorder: "#D9AF65",
        approvalBorder: "#C89468",
        activeBorder: "#70C5CA",
        scrollThumb: "#747F8F",
        scrollThumbHover: "#A5ADB8",
        text: "#E4E6E8",
        muted: "#A5ADB8",
        accent: "#70C5CA",
        accentText: "#70C5CA",
        success: "#88B878",
        danger: "#E68780",
        amber: "#D9AF65",
        warm: "#D19E77",
        portraitSurface: "#171A20",
        portraitTop: "#31404f",
        portraitBottom: "#111820",
        portraitBorder: "#101010",
        portraitAccent: "#2cdce5",
        portraitWarm: "#8ff8f6",
        portraitAttention: "#e0b665",
        portraitSpeech: "#8bffff",
        stageSurface: "#12172f",
        stageBorder: "#324855",
        stageSpotlight: "#1b2a33",
        stageSpotlightBorder: "#365461",
        badgeSurface: "#20242B",
        white: "#E4E6E8",
        hint: "#A5ADB8",
        stone: "#20242B",
        stoneHover: "#292E36",
        stonePressed: "#101216",
        grass: "#70C5CA",
        grassHover: "#88D4D8",
        grassPressed: "#5DAFB5",
        edge: "#70C5CA",
        shadow: "#101216",
        disabled: "#292E36",
        sky: "#14171C",
        strip: "#FF14171C",
        transcript: "#FF14171C",
        onDark: "#E4E6E8",
        cyan: "#70C5CA",
        gold: "#D9AF65",
        negative: "#F4938E",
        positive: "#9CD48C",
        selection: "#265A65",
        hoverRow: "#292E36",
        black: "#101010",
        petShadow: "#36070c13"
    })
    readonly property Settings preferences: Settings {
        location: typeof App !== "undefined" ? App.layoutSettingsUrl : "file:///tmp/pal-qml-test-layout.ini"
        category: "appearance"
        property string preset: Style.defaultPreset
        property string typography: "Hybrid"
        property string originalTypography: "Classic"
        property string originalAtmosphere: "Landscape"
        property string accent: "Automatic"
        property string density: "Comfortable"
        property int texture: 20
        property int saturation: 100
        property int textSize: 16
        property int messageGap: 16
        property int columnWidth: 920
        property int originalColumnWidth: 0
        property string atmosphere: "Solid"
        property string imagePath: ""
        property var projectImages: ({})
        property bool mascotMotion: true
        property bool sounds: false
    }
    readonly property bool original: activePreset === "Original"
    readonly property string activePreset: presets.includes(preferences.preset) ? preferences.preset : Style.defaultPreset
    readonly property string typography: original ? preferences.originalTypography : preferences.typography
    readonly property string atmosphere: original ? preferences.originalAtmosphere : preferences.atmosphere
    readonly property bool originalType: original && typography === "Classic"
    readonly property var presets: Object.keys(Style.presets)
    readonly property var accents: Object.keys(Style.accents)
    function resetTheme() {
        preferences.preset = Style.defaultPreset
        preferences.accent = "Automatic"
        preferences.saturation = 100
    }
    function paletteFor(id) { return Style.resolve(defaultPalette,id,preferences.accent,preferences.saturation) }
    readonly property var colors: paletteFor(activePreset)
    function syncPalette() {
        if (typeof App !== "undefined" && App.setPaletteTokens) App.setPaletteTokens(colors)
    }
    Component.onCompleted: syncPalette()
    onColorsChanged: syncPalette()
    readonly property color recent: colors.recent
    readonly property color tileEdge: colors.tileEdge
    readonly property color tileLight: colors.tileLight
    readonly property color faint: colors.faint
    readonly property color copper: colors.copper
    readonly property color error: colors.error
    readonly property color brightInk: colors.brightInk
    readonly property color background: colors.background
    readonly property color sidebar: colors.sidebar
    readonly property color surface: colors.surface
    readonly property color raised: colors.raised
    readonly property color input: colors.input
    readonly property color selected: colors.selected
    readonly property color codeKeyword: colors.codeKeyword
    readonly property color codeSurface: colors.codeSurface
    readonly property color userBubble: colors.userBubble
    readonly property color userInk: colors.userInk
    readonly property color userLink: colors.userLink
    readonly property color userCode: colors.userCode
    readonly property color userSnippet: colors.userSnippet
    readonly property color replyBubble: colors.replyBubble
    readonly property color replyInk: colors.replyInk
    readonly property color replyLink: colors.replyLink
    readonly property color replyCode: colors.replyCode
    readonly property color replySnippet: colors.replySnippet
    readonly property color nameplate: colors.nameplate
    readonly property color avatarEdge: colors.avatarEdge
    readonly property color playerName: colors.playerName
    readonly property color assistantName: colors.assistantName
    readonly property color approvalSurface: colors.approvalSurface
    readonly property color questionSurface: colors.questionSurface
    readonly property color warningSurface: colors.warningSurface
    readonly property color dangerSurface: colors.dangerSurface
    readonly property color questionBadge: colors.questionBadge
    readonly property color permissionBadge: colors.permissionBadge
    readonly property color overlayScrim: colors.overlayScrim
    readonly property color line: colors.line
    readonly property color subtle: colors.subtle
    readonly property color userBubbleBorder: colors.userBubbleBorder
    readonly property color border: colors.border
    readonly property color borderHover: colors.borderHover
    readonly property color borderStrong: colors.borderStrong
    readonly property color primaryBorder: colors.primaryBorder
    readonly property color dangerBorder: colors.dangerBorder
    readonly property color warningBorder: colors.warningBorder
    readonly property color approvalBorder: colors.approvalBorder
    readonly property color activeBorder: colors.activeBorder
    readonly property color scrollThumb: colors.scrollThumb
    readonly property color scrollThumbHover: colors.scrollThumbHover
    readonly property color text: colors.text
    readonly property color muted: colors.muted
    readonly property color accent: colors.accent
    readonly property color accentText: colors.accentText
    readonly property color success: colors.success
    readonly property color danger: colors.danger
    readonly property color amber: colors.amber
    readonly property color warm: colors.warm
    readonly property color portraitSurface: colors.portraitSurface
    readonly property color portraitTop: colors.portraitTop
    readonly property color portraitBottom: colors.portraitBottom
    readonly property color portraitBorder: colors.portraitBorder
    readonly property color portraitAccent: colors.portraitAccent
    readonly property color portraitWarm: colors.portraitWarm
    readonly property color portraitAttention: colors.portraitAttention
    readonly property color portraitSpeech: colors.portraitSpeech
    readonly property color stageSurface: colors.stageSurface
    readonly property color stageBorder: colors.stageBorder
    readonly property color stageSpotlight: colors.stageSpotlight
    readonly property color stageSpotlightBorder: colors.stageSpotlightBorder
    readonly property color badgeSurface: colors.badgeSurface
    readonly property color petShadow: colors.petShadow
    readonly property color white: colors.white
    readonly property color hint: colors.hint
    readonly property color stone: colors.stone
    readonly property color stoneHover: colors.stoneHover
    readonly property color stonePressed: colors.stonePressed
    readonly property color grass: colors.grass
    readonly property color grassHover: colors.grassHover
    readonly property color grassPressed: colors.grassPressed
    readonly property color edge: colors.edge
    readonly property color shadow: colors.shadow
    readonly property color disabled: colors.disabled
    readonly property color sky: colors.sky
    readonly property color strip: colors.strip
    readonly property color transcript: colors.transcript
    readonly property color onDark: colors.onDark
    readonly property color cyan: colors.cyan
    readonly property color gold: colors.gold
    readonly property color negative: colors.negative
    readonly property color positive: colors.positive
    readonly property color selection: colors.selection
    readonly property color hoverRow: colors.hoverRow
    readonly property color black: colors.black
    readonly property color focus: original ? black : accent
    readonly property int bevel: original ? 2 : 1
    readonly property int buttonSlice: 6 // Three 2px edges around the repeating stone texture.
    readonly property int frame: original ? 4 : 2
    readonly property int sprite: 24
    readonly property int themeLabel: 15
    readonly property int originalLabel: 22
    readonly property int navSize: originalType ? 32 : 15
    readonly property int navIcon: original ? 40 : 20
    readonly property int navHeight: original ? 54 : 40
    readonly property int formLabel: 14
    readonly property int touch: 44
    readonly property int stripHeight: 76
    readonly property int previewBanner: 180
    readonly property int header: original ? 56 : 48
    readonly property int tabHeight: original ? 48 : 40
    readonly property int heroWidth: 580
    readonly property int heroHeight: 216
    readonly property int heroButtonWidth: 420
    readonly property int heroAction: 64
    readonly property int heroTitle: 32
    readonly property string columnWidthKey: original ? "originalColumnWidth" : "columnWidth"
    readonly property int readingWidth: preferences[columnWidthKey] || 100000
    readonly property int worldHeight: 144
    readonly property int listHeight: 88
    readonly property int textInset: 6
    readonly property url art: Qt.resolvedUrl("../assets/overworld/")
    readonly property FontLoader pixelFont: FontLoader { source: "../assets/fonts/Jersey10-Regular.ttf" }
    readonly property FontLoader inter: FontLoader { source: "../assets/fonts/Inter.ttf" }
    readonly property FontLoader jetBrains: FontLoader { source: "../assets/fonts/JetBrainsMono.ttf" }
    readonly property string sans: inter.status === FontLoader.Ready ? inter.name : "sans-serif"
    readonly property string pixel: pixelFont.status === FontLoader.Ready ? pixelFont.name : sans
    readonly property string bodyFont: originalType ? "sans-serif" : typography === "Classic" ? pixel : sans
    readonly property string heading: typography === "Modern" ? sans : pixel
    readonly property int statusHeight: 28
    readonly property int activityBarHeight: originalType ? 40 : 36
    readonly property int messageAvatar: 48
    readonly property int messageTag: typography === "Modern" ? 15 : 22
    readonly property int bubbleRadius: 12
    readonly property int codeSize: Math.max(13, preferences.textSize - 2)
    readonly property int messageGap: preferences.messageGap
    readonly property int panelTarget: 32
    readonly property int focusWidth: 2
    readonly property color textDisabled: muted
    readonly property color info: accentText
    readonly property color transparent: "transparent"
    readonly property real disabledOpacity: 0.65
    readonly property int hairline: 1
    // Type scale (logical px); nothing is smaller than caption
    readonly property string font: originalType ? pixel : bodyFont
    readonly property int caption: originalType ? 18 : 12
    readonly property int secondary: originalType ? 18 : 13
    readonly property int body: originalType ? 22 : 14
    readonly property int message: preferences.textSize
    readonly property int section: originalType ? 28 : 18
    readonly property int title: originalType ? 38 : 22
    readonly property int page: title
    readonly property int display: originalType ? 38 : 28
    readonly property int wordmark: originalType ? 34 : 26
    readonly property int glyph: section
    readonly property string mono: jetBrains.status === FontLoader.Ready ? jetBrains.name : "monospace"
    readonly property real interfaceScale: typeof App !== "undefined" ? App.state.settings?.interfaceScale || 1 : 1
    readonly property int iconSmall: 16
    readonly property int iconSize: 20
    readonly property real iconStroke: 1.5
    readonly property int controlHeight: original && preferences.density === "Comfortable" ? 40 : preferences.density === "Compact" ? 32 : preferences.density === "Spacious" ? 40 : 36
    readonly property int rowDetailHeight: 56
    readonly property int compactHeight: 32
    readonly property int minimumTarget: 24
    readonly property real bodyLeading: originalType ? 1.18 : 1.32 // Inter line box × 1.32 gives about 1.6 em.
    readonly property real labelTracking: 0.6
    readonly property int tooltipTimeout: 5000
    readonly property int tooltipDelay: 600
    readonly property int fieldWidth: 180
    readonly property int pickerWidth: 200
    readonly property int menuWidth: 224
    readonly property int menuMaxHeight: 256
    readonly property int fieldActionInset: 36
    readonly property int toolbarHeight: 36
    readonly property int dialogNarrow: 448
    readonly property int dialogWidth: 520
    readonly property int dialogWide: 608
    readonly property int dialogLarge: 720
    // Text selected for copying needs a stronger highlight than a selected list row.
    readonly property color selectionFill: selection
    readonly property color selectionInk: white
    // Spacing scale
    readonly property int space1: 4
    readonly property int space2: 8
    readonly property int space3: 12
    readonly property int space4: 16
    readonly property int space5: 24
    readonly property int space6: 32
    readonly property int gutter: 20
    readonly property int avatarGalleryWide: 480
    readonly property int avatarTileWidth: 152
    readonly property int avatarTileCompact: 152
    readonly property int avatarTileHeight: 180
    readonly property int avatarPreviewSmall: 88
    readonly property int avatarPreviewWidth: 112
    // Field widths, multiline previews and responsive content areas.
    readonly property int fieldTiny: 80
    readonly property int fieldShort: 104
    readonly property int fieldMedium: 144
    readonly property int fieldLong: 280
    readonly property int editorShort: 88
    readonly property int editorMedium: 160
    readonly property int editorTall: 224
    readonly property int editorLarge: 280
    readonly property int rowTallHeight: 88
    readonly property int statusDot: 8
    readonly property int narrowPane: 352
    readonly property int compactPane: 400
    readonly property int formBreakpoint: 464
    readonly property int toolbarBreakpoint: 520
    readonly property int wideToolbar: 560
    readonly property int fullToolbar: 640
    readonly property int settingsBreakpoint: 700
    readonly property int twoColumnBreakpoint: 744
    readonly property int workspaceBreakpoint: 920
    readonly property int defaultWindowWidth: 1040
    readonly property int defaultWindowHeight: 780
    readonly property int panelWidth: 440
    readonly property int panelHeight: 860
    readonly property int sidebarMinimum: 220
    readonly property int sidebarDefault: 264
    readonly property int sidebarLimit: 400
    readonly property int railWidth: 60
    readonly property int paneMinimum: 360
    readonly property int paneDefault: 460
    readonly property int conversationMinimum: 416
    readonly property int settingsRailMinimum: 216
    readonly property int settingsRailWidth: 244
    readonly property int avatarSmall: 44
    readonly property int avatarMedium: 64
    readonly property int lineNumberWidth: 52
    readonly property int singleColumnMinimum: 488
    readonly property int attachmentThumbnail: 48
    readonly property int indicatorHeight: 4
    readonly property int labelIndent: 28
    readonly property int revealHold: 900
    readonly property int pageWidth: 1120
    readonly property int dashboardWidth: 1200
    readonly property int settingsWidth: 960
    readonly property int workflowWidth: 1120
    readonly property int commandWidth: 680
    readonly property int commandHeight: 600
    readonly property int bubbleHeight: 460
    readonly property int previewHeight: 240
    readonly property int detailHeight: 128
    readonly property int thumbCompact: 64
    readonly property int thumbWidth: 96
    readonly property int thumbHeight: 72
    readonly property int composerCompact: 116
    readonly property int composerNormal: 124
    readonly property int activityCompact: 220
    readonly property int galleryRowHeight: 200
    // The native pet and preview renderer share the artwork's 12:13 reference rectangle.
    readonly property int petWidth: 192
    readonly property int petHeight: petWidth * 13 / 12
    readonly property int portraitSize: 64
    readonly property int motionPreviewHeight: 320
    readonly property int motionActorWidth: 208
    readonly property int motionSpotlight: 202
    readonly property int expressionBadgeWidth: 116
    readonly property int expressionBadgeHeight: 28
    readonly property int speechBarWidth: 3
    // Shape
    readonly property int radiusChip: original ? 0 : 2
    readonly property int radiusControl: original ? 0 : 3
    readonly property int radiusCard: original ? 0 : 4
    readonly property int radiusPanel: radiusCard
    readonly property int radiusDialog: radiusCard
    readonly property int radius: radiusCard
    // Motion: reduced motion and quiet mode stop transitions; lower intensity shortens them and 0 stops them.
    readonly property bool reducedMotion: typeof App !== "undefined" && (App.state.settings?.reducedMotion === true || App.state.settings?.quiet === true)
    readonly property real motionScale: reducedMotion ? 0 : Math.max(0, Math.min(1, (typeof App !== "undefined" ? (App.state.settings?.motionIntensity ?? 0.7) : 0.7) / 0.7))
    readonly property int panoramaDuration: 90000
    readonly property int feedbackDuration: duration(120)
    readonly property int navigationDuration: duration(180)
    readonly property int easing: Easing.OutCubic
    function duration(ms) { return motionScale ? Math.max(60,Math.min(200,Math.round(ms * motionScale))) : 0 }
}
