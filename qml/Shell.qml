import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
Rectangle {
    id: shell
    objectName: "workspaceShell"
    property bool expanded: false
    property int page: 0
    property var returnPages: []
    property int workflowsTab: 0
    readonly property var tabs: [
        {key:"Chat", label:qsTr("Chat"), icon:"chat", page:0},
        {key:"Sessions", label:qsTr("Sessions"), icon:"sessions", page:1},
        {key:"Projects", label:qsTr("Projects"), icon:"projects", page:4},
        {key:"Desktop", label:qsTr("Desktop"), icon:"desktop", page:2},
        {key:"Settings", label:qsTr("Settings"), icon:"settings", page:3}
    ]
    property real pageOffset: 0
    // Reduced motion, quiet mode and zero intensity keep page changes instant (Theme.duration is then 0).
    readonly property bool animateNavigation: !expanded && Theme.navigationDuration > 0
    onPageChanged: { pageSlide.stop();pageOffset=0;syncApprovals() }
    onAnimateNavigationChanged: if(!animateNavigation){pageSlide.stop();pageOffset=0}
    function revealConversation() {
        // A Workbench explicitly opened on a narrow surface is a sheet over Chat. Choosing a
        // conversation or its Chat tab means reveal the transcript; keep dockOpen unchanged so
        // the person's saved split Workbench still returns in a wide workspace.
        if(!shell.wide){
            shell.workbenchFocused=false
            WorkbenchState.hide()
        }
    }
    function openConversation() {
        const fromSessions=page===1
        shell.revealConversation()
        page=0
        if(fromSessions&&animateNavigation){pageSlide.from=pageViewport.width;pageSlide.restart()}
        Qt.callLater(()=>conversation.focusComposer())
    }
    function showSessions() {
        page=1
        if(animateNavigation){pageSlide.from=-pageViewport.width;pageSlide.restart()}
        sessionsPage.ensure().focusSearch()
    }
    function navigate(target) {
        if(target===5){showWorkflows(0);return}
        if(target===0)shell.revealConversation()
        page=target
        App.rpc("navigation.record",{id:["page:chat","page:sessions","page:desktop","page:settings","page:projects","page:workflows"][target]})
        if(target===0)Qt.callLater(()=>conversation.focusComposer())
        else if(target===1)Qt.callLater(()=>sessionsPage.ensure().focusSearch())
        else if(target===2)Qt.callLater(()=>desktop.ensure().focusSearch())
        else if(target===3)Qt.callLater(()=>settingsPage.ensure().focusSearch())
        else if(target===4)Qt.callLater(()=>projectsPage.ensure().focusSearch())
    }
    function enterSecondaryPage(target) {
        if (page === target) return
        const previous = page < 5 ? [] : returnPages.slice()
        const index = previous.indexOf(target)
        returnPages = index < 0 ? previous.concat(page) : previous.slice(0, index)
        page = target
    }
    function showWorkflows(tab) {
        const next=tab===undefined?0:tab
        workflowsTab=next
        enterSecondaryPage(5)
        App.rpc("navigation.record",{id:"page:workflows"})
        Qt.callLater(()=>workflowsPage.ensure().openTab(next))
    }
    function leaveSecondaryPage() {
        const target = returnPages.length ? returnPages[returnPages.length - 1] : 0
        returnPages = returnPages.slice(0, -1)
        if (target < 5) navigate(target)
        else {
            page = target
            workflowsPage.ensure().focusInitial()
        }
    }
    function openFolder(id) { page=1;Qt.callLater(()=>sessionsPage.ensure().selectFolder(id)) }
    NumberAnimation { id:pageSlide;target:shell;property:"pageOffset";to:0;duration:Theme.navigationDuration;easing.type:Theme.easing }
    property var settings: App.state.settings || ({})
    property var sessions: App.state.sessions || []
    property var mcIdentity: null
    property int mcDetectRequest: -1
    readonly property bool mcToolsEnabled: settings.minecraft?.enabled !== false
    readonly property string mcActiveCwd: App.session?.cwd || ""
    function refreshMcStatusChip() {
        if (!App.connected || !mcToolsEnabled || !mcActiveCwd) { mcIdentity = null; mcDetectRequest = -1; return }
        mcDetectRequest = App.rpc("mc.detect", { path: mcActiveCwd })
    }
    onMcActiveCwdChanged: refreshMcStatusChip()
    onMcToolsEnabledChanged: refreshMcStatusChip()
    Connections {
        target: App
        function onConnectedChanged() { shell.refreshMcStatusChip() }
        function onResult(id, value) {
            if (id !== shell.mcDetectRequest) return
            shell.mcDetectRequest = -1
            shell.mcIdentity = (value && !value.error) ? value : null
        }
    }
    property var approvals: App.state.approvals || []
    property var globalApprovals: []
    property string approvalSessionId: App.selectedId
    function syncApprovals() {
        const next = approvals.filter(a => !(page===0 && a.sessionId===App.selectedId && (a.kind==="question" || (a.questions||[]).length>0)))
        if (JSON.stringify(next)!==JSON.stringify(globalApprovals)) globalApprovals=next
    }
    onApprovalsChanged: syncApprovals()
    onApprovalSessionIdChanged: syncApprovals()
    readonly property int activeAgents: sessions.reduce((count,s) => count+(s.agents||[]).filter(a => ["starting","running","waiting"].indexOf(a.status)>=0).length,0)
    readonly property int busySessions: sessions.filter(s => ["starting","working","stopping"].indexOf(s.status)>=0).length
    onBusySessionsChanged: {
        if (visible && !busySessions && App.connected && Theme.preferences.sounds && !settings.quiet) App.playFeedback()
    }
    readonly property var power: App.state.power || []
    readonly property int activePower: power.filter(lease=>lease.state==="active").length
    readonly property int endingPower: power.filter(lease=>lease.state==="ending").length
    readonly property int unconfirmedPower: power.filter(lease=>lease.state==="unconfirmed").length
    readonly property string powerText: unconfirmedPower ? unconfirmedPower+" power session"+(unconfirmedPower===1?" needs":"s need")+" attention" : endingPower ? endingPower+" power session"+(endingPower===1?" is":"s are")+" ending" : activePower ? activePower+" power session"+(activePower===1?" is":"s are")+" active" : ""
    color: Theme.background
    radius: expanded ? 0 : Theme.radiusPanel
    border.color: Theme.line
    border.width: expanded ? 0 : Theme.hairline
    implicitWidth: expanded ? Theme.defaultWindowWidth : Theme.panelWidth; implicitHeight: expanded ? Theme.defaultWindowHeight : Theme.panelHeight
    focus: true
    Keys.onEscapePressed: { if(workbenchFocused)restoreSplit();else if(workbenchVisible&&page===0)closeWorkbench();else if(page>=5)leaveSecondaryPage();else if(page!==0)navigate(0);else App.closePanel() }
    function toggleSidebar() {
        const collapse = !rail
        if (autoRail) closeWorkbench()
        WorkbenchState.layout.collapsed = collapse
    }
    Shortcut { id: sidebarShortcut; sequence: "Ctrl+B"; enabled: shell.wide; onActivated: shell.toggleSidebar() }
    Shortcut { sequence: "Ctrl+K"; onActivated: commandPalette.openPalette() }
    Shortcut { sequence: "Ctrl+N"; onActivated: shell.page===4?projectsPage.ensure().newProjectSession():newSession.open() }
    Shortcut { sequence: "Ctrl+,"; onActivated: shell.navigate(3) }
    readonly property bool wide: expanded && width >= Theme.workspaceBreakpoint
    readonly property bool defaultDock: workbench.canBrowse && WorkbenchState.layout.dockOpen
    readonly property bool workbenchVisible: page === 0 && (WorkbenchState.open || (wide && defaultDock))
    readonly property bool showWorkbenchToggle: page === 0 && (!!App.session.id || workbenchVisible)
    property bool workbenchFocused: false
    readonly property bool splitWorkbench: wide && workbenchVisible && !workbenchFocused
    readonly property int minSidebarWidth: Theme.sidebarMinimum
    readonly property int maxSidebarWidth: Math.min(Theme.sidebarLimit, width - (splitWorkbench ? Theme.paneMinimum + Theme.conversationMinimum : Theme.singleColumnMinimum))
    readonly property bool autoRail: splitWorkbench && maxSidebarWidth < minSidebarWidth
    readonly property bool rail: wide && (WorkbenchState.layout.collapsed || autoRail)
    readonly property bool chatHeader: wide && page === 0 && !workbenchFocused
    readonly property bool railHeader: chatHeader && rail
    readonly property int sidebarWidth: rail ? Theme.railWidth : Math.max(minSidebarWidth, Math.min(maxSidebarWidth, WorkbenchState.layout.sidebarWidth))
    readonly property real maxPaneWidth: Math.max(Theme.paneMinimum, Math.min(width * .58, width - sidebarWidth - Theme.conversationMinimum))
    readonly property real paneFooterSpace: workspaceFooter.reservedHeight + Theme.space2
    component WorkspaceGrip: PaneGrip {
        width: Theme.minimumTarget; height: parent.height; z: 1
        anchors.top: parent.top
        anchors.horizontalCenter: reversed ? parent.left : parent.right
        coordinateSpace: shell
        showIdleIndicator: false
    }
    function restoreSplit() {
        workbenchFocused = false
        Qt.callLater(() => workbench.focusActiveTab())
    }
    function closeWorkbench() {
        workbenchFocused = false
        if (wide) WorkbenchState.layout.dockOpen = false
        WorkbenchState.hide()
        Qt.callLater(() => conversation.focusComposer())
    }
    function toggleWorkbench() {
        if (workbenchVisible) closeWorkbench()
        else WorkbenchState.show("")
    }
    onWideChanged: if (!wide) workbenchFocused = false
    onWorkbenchVisibleChanged: if (!workbenchVisible) workbenchFocused = false
    readonly property string statusText: App.brokerUnresponsive ? "PAL is not responding…" : !App.connected ? "Reconnecting…" : approvals.length ? approvals.length+" waiting for input" : busySessions ? busySessions+(busySessions===1?" conversation working":" conversations working") : "Ready"
    readonly property bool bypassActive: !!(settings.bypassCliPermissions || settings.bypassComputerPermissions)
    readonly property string permissionText: settings.paused?"Tools paused":bypassActive?[settings.bypassCliPermissions?"CLI bypass":"",settings.bypassComputerPermissions?"Computer bypass":""].filter(s=>s).join(" · "):settings.profile==="manual"?"Manual desktop controls":settings.profile==="broad"?"Broad control · project grants apply":(settings.categories||[]).length+" AI desktop categories enabled"
    // Paused tools and permission bypasses stay visible in the one-row compact header.
    readonly property string compactStatus: statusText+(settings.paused||bypassActive?" · "+permissionText:"")
    // The conversation's own error banner already says what failed there.
    readonly property bool toastVisible: App.toast.length>0&&!(page===0&&App.toast===(App.session.error||""))
    CScene {
        objectName: "workspaceScene"
        anchors.fill: parent
        anchors.leftMargin: shell.wide && !shell.railHeader ? shell.sidebarWidth : 0
        dimmed: shell.page !== 0 || !!App.session.id
    }
    Rectangle { visible: !shell.wide; width: parent.width; height: Theme.stripHeight; color: Theme.strip }
    component HeaderPortrait: Item {
        Layout.preferredWidth: Theme.original && shell.wide ? Theme.space6*2 : Theme.toolbarHeight
        Layout.preferredHeight: Layout.preferredWidth
        CFrame {
            visible: Theme.original
            anchors.fill: parent
            color: Theme.portraitSurface; border.color: Theme.portraitBorder
            recessed: true
        }
        CSprite {
            anchors.fill: parent; anchors.margins: Theme.original ? Theme.space1 : 0; sprite: "head"
            opacity: App.connected ? 1 : Theme.disabledOpacity
            rotation: !Theme.preferences.mascotMotion || Theme.reducedMotion ? 0 : shell.approvals.length ? -8 : App.session.error ? 6 : 0
            scale: Theme.preferences.mascotMotion && !Theme.reducedMotion && shell.busySessions ? 1.08 : 1
            Behavior on scale { NumberAnimation { duration: Theme.navigationDuration } }
            Behavior on rotation { NumberAnimation { duration: Theme.navigationDuration } }
        }
    }
    RowLayout {
        enabled:!App.state.recoveryPending
        anchors.fill: parent
        anchors.margins: shell.expanded ? 0 : Theme.hairline
        spacing: 0
        CFrame {
            large: true; raised: Theme.original; border.width: Theme.original ? Theme.bevel : 0
            id: sidebar
            visible: shell.wide
            Layout.preferredWidth: shell.sidebarWidth
            Layout.minimumWidth: shell.sidebarWidth
            Layout.maximumWidth: shell.sidebarWidth
            Layout.fillHeight: true
            Layout.topMargin: shell.railHeader ? Theme.header : 0
            color: Theme.sidebar
            Rectangle {
                id: railSlot
                visible: shell.railHeader
                anchors.bottom: parent.top
                width: parent.width; height: Theme.header
                color: Theme.original ? Theme.strip : Theme.transparent
            }
            Rectangle { anchors.right: parent.right; width: Theme.hairline; height: parent.height; color: Theme.line }
            Flickable {
                id: sidebarScroll
                anchors.fill: parent
                // Keyboard traversal also reveals the import button on short screens.
                Connections {
                    target: shell.Window.window
                    function onActiveFocusItemChanged() {
                        const focus=shell.Window.window?.activeFocusItem
                        if (!focus || !sidebar.visible || sidebarScroll.contentHeight<=sidebarScroll.height) return
                        let ancestor=focus
                        while (ancestor && ancestor!==sidebarItems) ancestor=ancestor.parent
                        if (!ancestor) return
                        const top=focus.mapToItem(sidebarScroll.contentItem,0,0).y
                        const bottom=top+focus.height+Theme.space2
                        if (top<sidebarScroll.contentY) sidebarScroll.contentY=Math.max(0,top-Theme.space2)
                        else if (bottom>sidebarScroll.contentY+sidebarScroll.height) sidebarScroll.contentY=Math.min(sidebarScroll.contentHeight-sidebarScroll.height,bottom-sidebarScroll.height)
                    }
                }
                contentWidth: width
                contentHeight: Math.max(height, sidebarItems.implicitHeight + 2*Theme.space3)
                boundsBehavior: Flickable.StopAtBounds
                clip: true
                // The outer scroll area shares the gutter with the resize grip.
                // Keep the independent, draggable history scrollbar inside the list.
                ScrollIndicator.vertical: ScrollIndicator {
                    padding: Theme.hairline
                    contentItem: Rectangle {
                        implicitWidth: Theme.space1
                        radius: Theme.radiusChip
                        color: Theme.scrollThumb
                        visible: sidebarScroll.contentHeight > sidebarScroll.height
                    }
                }
            ColumnLayout {
                id: sidebarItems
                x: shell.rail ? Theme.space2 : Theme.space3
                y: Theme.space3
                width: sidebarScroll.width - 2*x
                height: sidebarScroll.contentHeight - 2*y
                spacing: Theme.gutter
                RowLayout {
                    Layout.fillWidth: true; spacing: Theme.space2
                    visible: !shell.railHeader
                    HeaderPortrait { visible: !shell.rail }
                    ColumnLayout {
                        visible: !shell.rail; Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 0
                        Text {
                            Layout.fillWidth: true; Layout.minimumWidth: 0
                            text: App.assistantName === "PAL" ? "PAL for MC" : App.assistantName
                            textFormat: Text.PlainText; elide: Text.ElideRight
                            color: Theme.text; font.family: Theme.heading; font.pixelSize: Theme.wordmark
                        }
                        RowLayout {
                            spacing: Theme.space1; Layout.fillWidth: true
                            Rectangle {
                                width: Theme.statusDot; height: width; radius: Theme.radiusChip
                                color: !App.connected ? Theme.error : shell.approvals.length ? Theme.amber : Theme.success
                            }
                            CText { text: shell.statusText; font.pixelSize: Theme.caption; color: Theme.muted; wrapMode: Text.NoWrap; elide: Text.ElideRight }
                        }
                    }
                    Item {
                        id: navigationSlot; visible: !shell.chatHeader
                        Layout.alignment: Qt.AlignCenter
                        Layout.preferredWidth: Theme.panelTarget; Layout.preferredHeight: Theme.panelTarget
                    }
                }
                GridLayout {
                    Layout.fillWidth: true
                    columns: shell.rail ? 1 : 2
                    columnSpacing: Theme.space1
                    rowSpacing: Theme.space1
                    CButton {
                        objectName: "sidebarNewSession"
                        implicitHeight: Theme.tabHeight
                        Layout.fillWidth: true
                        text: shell.rail ? "" : qsTr("New session")
                        iconName: "plus"
                        alignLeft: !shell.rail
                        font.pixelSize: Theme.originalType ? Theme.body : Theme.navSize
                        help: qsTr("Start a session (Ctrl+N)")
                        Accessible.name: qsTr("New session")
                        onClicked: newSession.open()
                    }
                    CButton {
                        objectName: "sidebarCommandPalette"
                        Layout.fillWidth: shell.rail
                        iconName: "search"
                        implicitWidth: Theme.tabHeight; implicitHeight: Theme.tabHeight
                        help: qsTr("Search PAL (Ctrl+K)")
                        Accessible.name: qsTr("Search PAL")
                        onClicked: commandPalette.openPalette()
                    }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: Theme.space1
                    Repeater {
                        model: shell.tabs
                        SidebarTab {
                            required property var modelData
                            required property int index
                            objectName: "tab_" + modelData.key
                            label: modelData.label
                            iconOnly: shell.rail
                            iconName: modelData.icon
                            primary: shell.page === modelData.page
                            onClicked: shell.navigate(modelData.page)
                        }
                    }
                    SidebarTab {
                        objectName: "sidebarWorkflows"; label: qsTr("Workflows"); iconName: "workflow"
                        iconOnly: shell.rail; primary: shell.page === 5
                        onClicked: shell.showWorkflows(0)
                    }
                }
                SessionList {
                    visible: !shell.rail && shell.page !== 1
                    Layout.fillWidth: true; Layout.fillHeight: true
                    Layout.minimumHeight: Theme.editorMedium + Theme.controlHeight
                    compact: true
                    onCreateRequested: newSession.open()
                    onSessionActivated: shell.openConversation()
                }
                Item { visible: shell.rail || shell.page === 1; Layout.fillHeight: true }
                CButton {
                    visible: shell.rail; iconName: "terminal"; Layout.fillWidth: true
                    quiet: true; help: qsTr("Import terminal session")
                    onClicked: { shell.showSessions(); sessionsPage.ensure().showHistory() }
                }
            }
            }
            WorkspaceGrip {
                id: sidebarGrip; objectName: "sidebarResize"
                visible: !shell.rail
                height: Math.max(0, parent.height - shell.paneFooterSpace)
                label: qsTr("Resize sidebar"); extent: sidebar.width
                minimum: shell.minSidebarWidth; maximum: shell.maxSidebarWidth
                onResized: size => WorkbenchState.layout.sidebarWidth = size
                onResetRequested: WorkbenchState.layout.sidebarWidth = Theme.sidebarDefault
            }
        }
        ColumnLayout {
            Layout.fillWidth:true;Layout.fillHeight:true;Layout.minimumWidth:0
            Layout.margins: shell.wide ? 0 : Theme.space2
            Layout.bottomMargin: workspaceFooter.visible ? workspaceFooter.reservedHeight : Theme.space2
            spacing:shell.wide ? Theme.space3 : Theme.space2
            RowLayout {
                visible:!shell.wide
                Layout.fillWidth:true;spacing:Theme.space2
                HeaderPortrait {}
                ColumnLayout {
                    Layout.fillWidth:true;Layout.minimumWidth:0;spacing:Theme.space1
                    Text { Layout.fillWidth:true;Layout.minimumWidth:0;text:App.assistantName;textFormat:Text.PlainText;elide:Text.ElideRight;color:Theme.white;font.family:Theme.font;font.pixelSize:Theme.section;font.weight:Font.DemiBold }
                    CText { objectName:"compactStatus";Layout.fillWidth:true;text:shell.compactStatus;color:!App.connected||settings.paused||shell.bypassActive?Theme.gold:Theme.white;font.pixelSize:Theme.caption;maximumLineCount:1;elide:Text.ElideRight;Accessible.name:text }
                }
                CButton {
                    objectName:"openCommandPalette";implicitWidth:Theme.controlHeight;implicitHeight:Theme.controlHeight;leftPadding:Theme.space2;rightPadding:Theme.space2
                    help:"Search PAL (Ctrl+K)";Accessible.name:"Search PAL"
                    iconName: "search"
                    onClicked:commandPalette.openPalette()
                }
                CButton {
                    objectName:"shellPermissionCenter";implicitWidth:Theme.controlHeight;implicitHeight:Theme.controlHeight;leftPadding:Theme.space2;rightPadding:Theme.space2
                    help:"Permissions · "+shell.permissionText;Accessible.name:"Permissions"
                    contentItem:CIcon { name:"shield";color:settings.paused||shell.bypassActive?Theme.gold:Theme.white }
                    onClicked:permissionCenter.open()
                }
                CButton { objectName:"expandWindow";text:"";iconName:expanded?"hide":"expand";help:expanded?"Hide window":"Expand workspace";onClicked:expanded?App.closePanel():App.expand() }
            }
            RowLayout {
                visible:!shell.wide;Layout.fillWidth:true;spacing:Theme.space1
                Repeater {
                    model: shell.tabs.concat([{key:"Workflows",label:qsTr("Workflows"),icon:"workflow",page:5}])
                    SidebarTab {
                        required property var modelData
                        objectName: "tab_" + modelData.key
                        Layout.preferredWidth: 1
                        horizontal: true
                        iconOnly: shell.width < Theme.settingsBreakpoint
                        label: modelData.label
                        iconName: modelData.icon
                        primary: shell.page === modelData.page
                        onClicked: shell.navigate(modelData.page)
                    }
                }
            }

            Rectangle {
                visible:!!settings.paused;Layout.fillWidth:true;implicitHeight:pausedText.implicitHeight+Theme.gutter;radius:Theme.radiusControl;color:Theme.warningSurface;border.color:Theme.warningBorder
                CText { id:pausedText;anchors.fill:parent;anchors.margins:Theme.space2;text:"AI actions, search and memory are paused.";color:Theme.amber;font.pixelSize:Theme.secondary }
            }
            CFrame {
                visible: !!App.state.recoveryWarning
                Layout.fillWidth: true
                implicitHeight: recoveryRow.implicitHeight + Theme.gutter
                color: Theme.warningSurface
                RowLayout {
                    id: recoveryRow
                    anchors.fill: parent; anchors.margins: Theme.space2
                    CText { text: App.state.recoveryWarning || ""; color: Theme.amber; font.pixelSize: Theme.caption }
                    CButton { text: "Dismiss"; onClicked: App.rpc("recovery.dismissWarning", {}) }
                }
            }
            Rectangle {
                visible:!shell.wide&&shell.powerText.length>0;Layout.fillWidth:true;implicitHeight:powerStatusRow.implicitHeight+Theme.gutter
                radius:Theme.radiusControl;color:shell.unconfirmedPower?Theme.dangerSurface:Theme.warningSurface;border.color:shell.unconfirmedPower?Theme.dangerBorder:Theme.warningBorder
                RowLayout {
                    id:powerStatusRow;x: Theme.space2;y: Theme.space2;width:parent.width-Theme.gutter;spacing:Theme.space2
                    CText { text:shell.powerText;color:shell.unconfirmedPower?Theme.danger:Theme.amber;font.pixelSize:Theme.secondary;font.weight:Font.DemiBold }
                    CButton { text:"Review";quiet:true;implicitHeight:Theme.compactHeight;onClicked:permissionCenter.open() }
                }
            }
            ScrollView {
                id:approvalsScroll;objectName:"globalApprovals";visible:shell.globalApprovals.length>0
                Layout.fillWidth:true;Layout.preferredHeight:Math.min(shell.height*.28,approvalColumn.implicitHeight)
                clip:true;contentWidth:availableWidth;contentHeight:approvalColumn.implicitHeight;rightPadding:approvalColumn.implicitHeight>shell.height*.28?Theme.minimumTarget:Theme.space2
                ScrollBar.horizontal.policy:ScrollBar.AlwaysOff;ScrollBar.vertical:CScrollBar{}
                Column {
                    id:approvalColumn;width:approvalsScroll.availableWidth;spacing:Theme.space2
                    Repeater { model:shell.globalApprovals;ApprovalCard { required property var modelData;width:approvalColumn.width;approval:modelData } }
                }
            }
            Item {
                id:pageViewport
                Layout.fillWidth:true;Layout.fillHeight:true;Layout.minimumWidth:0;Layout.minimumHeight:Theme.editorMedium;clip:true
                readonly property int inset: shell.page === 0 ? 0 : width >= Theme.workspaceBreakpoint ? Theme.heroAction : width >= Theme.fullToolbar ? Theme.space6 : Theme.space3
                Rectangle { visible: shell.page !== 0; width: parent.width; height: Theme.header; color: Theme.strip }
                CFrame {
                    visible: shell.page !== 0
                    large: true; border.width: 0
                    anchors.fill: parent
                    anchors.topMargin: Theme.header + Theme.space3
                    anchors.bottomMargin: Theme.space3
                    anchors.leftMargin: Math.max(0, pageViewport.inset - Theme.space4)
                    anchors.rightMargin: anchors.leftMargin
                }
                StackLayout {
                    // Under the compact Workbench sheet the conversation is hidden, not just covered, so
                    // Tab and screen readers cannot reach a composer the person cannot see.
                    anchors.fill:parent
                    anchors.leftMargin: pageViewport.inset
                    anchors.rightMargin: pageViewport.inset
                    // Keep the viewport height stable while switching pages. A
                    // transiently taller list clamps the last session's scroll offset.
                    anchors.bottomMargin: Theme.space2
                    currentIndex:shell.page;visible:!workbenchSheet.visible
                    transform:Translate { x:shell.pageOffset }
                    Chat { id:conversation;showBackButton:!shell.wide
                        showSidebarToggle: shell.chatHeader && !shell.rail
                        onProjectRequested:cwd=>newSession.openFolder(cwd)
                        onBackRequested:shell.showSessions();onCreateRequested:newSession.open()
                        onNavigateRequested:target=>{if(target==="clock")clockView.openFor(App.selectedId);else if(target==="connections"){shell.navigate(3);settingsPage.ensure().open("connections","")}else if(target==="settings")shell.navigate(3);else if(target==="sessions")shell.showSessions();else if(target==="desktop")shell.navigate(2);else if(target==="new")newSession.open();else shell.navigate(0)} }
                    LazyPage {
                        id: sessionsPage; selected: shell.page === 1; pageSource: "SessionList.qml"
                        onLoaded: {
                            item.sessionActivated.connect(shell.openConversation)
                            item.createRequested.connect(() => newSession.open())
                        }
                    }
                    LazyPage {
                        id: desktop; selected: shell.page === 2; pageSource: "Desktop.qml"
                        onLoaded: item.settingsRequested.connect(category => { shell.navigate(3); settingsPage.ensure().open(category, "") })
                    }
                    LazyPage { id: settingsPage; selected: shell.page === 3; pageSource: "Settings.qml" }
                    LazyPage {
                        id: projectsPage; selected: shell.page === 4; pageSource: "Projects.qml"
                        onLoaded: {
                            item.sessionActivated.connect(shell.openConversation)
                            item.showWorkflowsAction = Qt.binding(() => !shell.wide)
                            item.workflowsRequested.connect(() => shell.showWorkflows(0))
                            item.projectRequested.connect((cwd, archived) => { shell.page = 1; sessionsPage.ensure().selectProject(cwd, archived) })
                        }
                    }
                    LazyPage {
                        id: workflowsPage; selected: shell.page === 5; pageSource: "Workflows.qml"
                        initialProperties: ({requestedTab: shell.workflowsTab})
                        onLoaded: {
                            item.backRequested.connect(shell.leaveSecondaryPage)
                            item.sessionRequested.connect(id => { App.selectedId = id; shell.openConversation() })
                        }
                    }
                }
                // Notices float over the page instead of pushing it down. They take no input, so the
                // controls beneath stay usable, and fade while the pointer is over them.
                CFrame {
                    objectName:"toast";visible:shell.toastVisible;z:10;opacity:toastHover.hovered?0.2:1
                    anchors.top:parent.top;anchors.horizontalCenter:parent.horizontalCenter
                    anchors.topMargin: shell.wide && parent.width >= Theme.workspaceBreakpoint ? Theme.space1 : Theme.header
                    width:Math.min(parent.width,Theme.compactPane)
                    implicitHeight:toastText.implicitHeight+Theme.gutter
                    radius:Theme.radiusControl;color:Theme.raised;border.color:Theme.borderStrong
                    Accessible.role:Accessible.AlertMessage;Accessible.name:App.toast
                    Text { id:toastText;anchors.fill:parent;anchors.margins:Theme.space2;text:App.toast;color:Theme.text;font.family:Theme.font;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap;maximumLineCount:5;elide:Text.ElideRight }
                    HoverHandler { id:toastHover }
                }
                // The compact panel shows the Workbench as one focused sheet over the conversation.
                Item { id:workbenchSheet;objectName:"workbenchSheet";anchors.fill:parent;z:5;visible:shell.workbenchVisible&&(!shell.wide||shell.workbenchFocused);onVisibleChanged:if(visible)Qt.callLater(()=>workbench.focusActiveTab()) }
            }
        }
        Item {
            id: workbenchSide; objectName: "workbenchSide"; visible: shell.splitWorkbench
            Layout.preferredWidth: Math.max(Theme.paneMinimum, Math.min(shell.maxPaneWidth, WorkbenchState.paneWidth))
            Layout.fillHeight: true
            Layout.bottomMargin: shell.paneFooterSpace
            Rectangle {
                anchors.top: parent.bottom; width: parent.width; height: shell.paneFooterSpace
                color: Theme.sidebar
                Rectangle {
                    anchors.left: parent.left; anchors.right: parent.right; anchors.margins: Theme.space3
                    height: Theme.hairline; color: Theme.subtle
                }
            }
            WorkspaceGrip {
                objectName: "workbenchResize"; reversed: true
                label: qsTr("Resize Workbench"); extent: workbenchSide.width
                minimum: Theme.paneMinimum; maximum: shell.maxPaneWidth
                onResized: size => WorkbenchState.paneWidth = size
                onResetRequested: WorkbenchState.paneWidth = Theme.paneDefault
            }
        }
    }
    Rectangle {
        color: Theme.original ? Theme.strip : Theme.sidebar
        Rectangle { height: Theme.hairline; width: parent.width; color: Theme.line }
        id: workspaceFooter
        readonly property bool hasJobs: (App.state.jobs || []).length > 0
        visible: true
        enabled: !App.state.recoveryPending
        anchors.left: parent.left; anchors.right: parent.right; anchors.bottom: parent.bottom
        anchors.leftMargin: shell.wide ? shell.sidebarWidth : 0
        anchors.rightMargin: 0
        anchors.bottomMargin: 0
        implicitHeight: Theme.statusHeight
        readonly property real reservedHeight: height
        RowLayout {
            id: statusBar
            spacing: Theme.space1
            anchors.fill: parent
            anchors.leftMargin: Theme.space2; anchors.rightMargin: Theme.space2
            CIcon { visible: parent.width > Theme.formBreakpoint; name: "shield"; Layout.preferredWidth: Theme.iconSmall; color: Theme.original ? Theme.white : Theme.muted }
            Repeater {
                model: ["CLI", "Computer"]
                CButton {
                    required property string modelData
                    readonly property string key: modelData === "CLI" ? "bypassCliPermissions" : "bypassComputerPermissions"
                    readonly property bool bypassed: shell.settings[key] === true
                    objectName: key + "Status"
                    quiet: true; onDark: true; implicitHeight: Theme.statusHeight
                    leftPadding: Theme.space1; rightPadding: Theme.space1
                    font.pixelSize: Theme.caption
                    text: modelData + " bypass " + (shell.settings[key] === undefined ? "—" : bypassed ? "on" : "off")
                    Layout.minimumWidth: implicitWidth
                    help: qsTr("Review %1 permission prompts").arg(modelData)
                    contentItem: Text { text: parent.text; font: parent.font; verticalAlignment: Text.AlignVCenter; color: Theme.original ? (parent.bypassed ? Theme.gold : Theme.white) : parent.bypassed ? Theme.amber : Theme.muted }
                    onClicked: { shell.navigate(3); settingsPage.ensure().open("assistance",key) }
                }
            }
            Item { Layout.fillWidth: true }
            // A04: downloads, indexing and file transcription, listed together while any is running.
            CButton {
                id:backgroundWork;onDark:true;objectName:"backgroundWork";visible:(App.state.jobs||[]).length>0;quiet:true;implicitHeight:Theme.statusHeight;font.pixelSize:Theme.caption
                text:statusBar.width < Theme.fullToolbar ? String((App.state.jobs||[]).length) + " tasks" : (App.state.jobs||[]).length===1?"1 background task":(App.state.jobs||[]).length+" background tasks"
                onClicked:jobsPopup.open()
                Popup {
                    id:jobsPopup;objectName:"backgroundWorkList";y:-height-Theme.space1;x:Math.min(0,parent.width-width);width:Theme.narrowPane;padding:Theme.space3
                    background:CFrame {}
                    contentItem:ColumnLayout {
                        spacing:Theme.space2
                        Repeater {
                            model:App.state.jobs||[]
                            RowLayout {
                                required property var modelData
                                required property int index
                                Layout.fillWidth:true
                                CText { objectName:"backgroundJob_"+index;Layout.fillWidth:true;elide:Text.ElideRight;font.pixelSize:Theme.secondary
                                    text:modelData.label+(modelData.progress?" · "+Math.round(100*modelData.progress.done/Math.max(1,modelData.progress.total))+"%":"") }
                                CButton { objectName:"backgroundJobCancel_"+index;text:"Cancel";danger:true;implicitHeight:Theme.compactHeight;onClicked:App.rpc("jobs.cancel",{id:modelData.id}) }
                            }
                        }
                        CText { visible:!(App.state.jobs||[]).length;text:"Nothing is running in the background.";color:Theme.muted;font.pixelSize:Theme.secondary }
                    }
                }
            }
            Text { visible:shell.wide&&!App.connected;text:App.brokerUnresponsive?"Not responding":"Offline";color:Theme.gold;font.family:Theme.font;font.pixelSize:Theme.caption }
            CButton {
                objectName: "mcStatusChip"
                onDark: true
                visible: statusBar.width > Theme.fullToolbar && shell.mcToolsEnabled && !!shell.mcIdentity && shell.mcIdentity.kind !== "general_folder"
                iconName: "setups"
                quiet: true
                implicitHeight: Theme.statusHeight
                text: shell.mcIdentity
                    ? (shell.mcIdentity.loader && shell.mcIdentity.loader !== "unknown" ? shell.mcIdentity.loader : shell.mcIdentity.kind)
                      + (shell.mcIdentity.mcVersion ? " " + shell.mcIdentity.mcVersion : "")
                    : ""
                help: qsTr("Open Workbench › Minecraft inspector")
                onClicked: { shell.page = 0; WorkbenchState.show("minecraft") }
            }
            CButton { objectName:"shellPermissionCenter";visible:shell.wide;text:"Permissions";quiet:true;onDark:true;font.pixelSize:Theme.caption;implicitHeight:Theme.statusHeight;onClicked:permissionCenter.open() }
        }
    }
    PaneToggle {
        id: sidebarToggle; objectName: "sidebarToggle"
        parent: shell.railHeader ? railSlot : shell.chatHeader ? conversation.sidebarHost : navigationSlot
        anchors.centerIn: parent
        anchors.horizontalCenterOffset: shell.railHeader ? Theme.space3 + (Theme.panelTarget - Theme.railWidth) / 2 : 0
        paneOpen: !shell.rail; iconName: "sidebar"
        onDark: Theme.original && shell.chatHeader
        Accessible.name: paneOpen ? qsTr("Collapse sidebar") : qsTr("Expand sidebar")
        help: Accessible.name + " (" + sidebarShortcut.nativeText + ")"
        onClicked: {
            const keepKeyboardFocus = visualFocus
            shell.toggleSidebar()
            if (keepKeyboardFocus && visible) Qt.callLater(() => sidebarToggle.forceActiveFocus(Qt.TabFocusReason))
        }
    }
    WorkbenchToggle {
        id: workbenchToggle
        objectName: shell.wide ? "chatWorkbench" : "compactWorkbenchToggle"
        visible: shell.showWorkbenchToggle
        parent: conversation.panelHost
        anchors.centerIn: parent
        workbenchOpen: shell.workbenchVisible; pendingChanges: workbench.pendingChanges
        onClicked: {
            const keepKeyboardFocus = visualFocus
            shell.toggleWorkbench()
            if (keepKeyboardFocus && visible) Qt.callLater(() => workbenchToggle.forceActiveFocus(Qt.TabFocusReason))
        }
    }
    // One Workbench per window, moved between the side pane and the compact sheet so its panes, scroll
    // positions and drafts survive a resize.
    Workbench {
        id:workbench
        parent:shell.splitWorkbench?workbenchSide:workbenchSheet
        anchors.fill:parent
        compact:!shell.wide
        focusedPane: shell.workbenchFocused
        onFocusRequested: { shell.workbenchFocused = !shell.workbenchFocused; Qt.callLater(() => workbench.focusActiveTab()) }
        onCloseRequested: shell.closeWorkbench()
        onSettingsRequested:(category,target)=>{shell.navigate(3);Qt.callLater(()=>settingsPage.ensure().open(category,target))}
        onWorkflowsRequested:shell.showWorkflows(0)
    }
    Connections {
        target: WorkbenchState
        function onImageStaged(sessionId) {
            if (!shell.visible || sessionId !== App.selectedId || shell.page !== 0) return
            if (!shell.wide) shell.closeWorkbench()
            else { shell.workbenchFocused = false; Qt.callLater(() => conversation.focusComposer()) }
        }
    }
    Connections { target:WorkbenchState;function onRequested(){if(shell.page!==0)shell.page=0;if(shell.wide)WorkbenchState.layout.dockOpen=true;Qt.callLater(()=>workbench.focusActiveTab())} }
    Connections { target:App;function onAttachmentRequested(path){shell.page=0} }
    // M16: while responsiveness is measured, the window samples how late its own timer fires and sends an
    // aggregate every thirty seconds. When off, the timer is stopped.
    property var lagSamples:[]
    property real lagExpected:0
    Timer {
        id:lagTimer;interval:250;repeat:true;running:App.connected&&App.state.settings?.responsiveness===true
        onRunningChanged:{shell.lagSamples=[];shell.lagExpected=0}
        onTriggered:{
            const now=Date.now();if(shell.lagExpected)shell.lagSamples.push(Math.max(0,now-shell.lagExpected));shell.lagExpected=now+interval
            if(shell.lagSamples.length>=120){const sorted=shell.lagSamples.slice().sort((a,b)=>a-b);App.rpc("diagnostics.uiLag",{p50:sorted[Math.floor(sorted.length*.5)],p90:sorted[Math.floor(sorted.length*.9)],max:sorted[sorted.length-1],samples:sorted.length});shell.lagSamples=[]}
        }
    }
    // The compact panel is for a quick ask: opening it puts the keyboard in the composer.
    Connections {
        target:shell.Window.window
        function onVisibleChanged(){if(shell.Window.window&&shell.Window.window.visible&&!shell.expanded&&shell.page===0)Qt.callLater(()=>conversation.focusComposer())}
    }
    Connections { target:App;function onNewConversationRequested(folder){if(shell.expanded)newSession.openFolder(folder)} }
    NewSession {
        id: newSession; objectName: "createSessionDialog"
        onSessionOpened: shell.openConversation()
        onClosed: { imported = ({}) }
    }
    PermissionCenter { id:permissionCenter }
    CommandPalette {
        id:commandPalette
        onSessionRequested:id=>{App.selectedId=id;App.rpc("session.read",{id:id});shell.openConversation()}
        onFolderRequested:id=>shell.openFolder(id)
        onSettingsRequested:(category,target)=>{shell.page=3;Qt.callLater(()=>settingsPage.ensure().open(category,target))}
        onPageRequested:target=>shell.navigate(target)
        onDesktopRequested:query=>{shell.page=2;Qt.callLater(()=>desktop.ensure().showSearch(query))}
        onWorkflowsRequested:shell.showWorkflows(1)
        onClockRequested:Qt.callLater(()=>clockView.openFor(App.selectedId))
    }
    ClockView { id:clockView;onSettingsRequested:(category,target)=>{shell.page=3;Qt.callLater(()=>settingsPage.ensure().open(category,target))} }
    Shortcut { sequence:"Ctrl+Shift+W";onActivated:shell.toggleWorkbench() }
    CDialog {
        id: welcome; objectName: "welcomeDialog"
        property int request: -1
        property string problem: ""
        property bool deferred: false
        closePolicy: request < 0 ? Popup.CloseOnEscape : Popup.NoAutoClose
        onClosed: if (App.connected && settings.onboarding && request < 0) deferred = true
        accessibleTitle: qsTr("Welcome to %1 for Minecraft").arg(App.assistantName)
        onOpened: startup.forceActiveFocus(Qt.TabFocusReason)
        visible: App.connected && settings.onboarding === true && !deferred
        RowLayout {
            Layout.fillWidth: true; spacing: Theme.space3
            HeaderPortrait {}
            CText { text: welcome.accessibleTitle; font.pixelSize: Theme.page; font.weight: Font.DemiBold; Accessible.role: Accessible.Heading }
        }
        CText { text:qsTr("Inspect Forge, NeoForge, Fabric, Quilt, resource/data packs, and modpacks offline, verify mod-to-instance SHA-256 build parity, and keep conversations running in the background when you close the panel.") }
        CCheckBox { id:startup;objectName:"welcomeAutostart";text:qsTr("Start PAL for Minecraft when I log in") }
        CText { text:"Desktop AI tools start disabled. Enable the categories you want in Settings. Minecraft target inspection, build parity, and resource resolution work completely offline without configuring any AI provider.";color:Theme.muted;font.pixelSize:Theme.secondary }
        CText {
            visible: !!welcome.problem
            text: welcome.problem
            color: Theme.danger
            Accessible.role: Accessible.AlertMessage
        }
        CButton {
            objectName: "welcomeDone"
            text: welcome.request < 0 ? qsTr("Get started") : qsTr("Saving…")
            prominent: true
            enabled: welcome.request < 0 && App.connected
            Layout.fillWidth: true
            onClicked: {
                if (startup.checked && !App.setAutostart(true)) {
                    welcome.problem = qsTr("PAL could not save the login setting. Clear the checkbox to continue.")
                    return
                }
                welcome.problem = ""
                welcome.request = App.rpc("settings.update", {onboarding:false})
            }
        }
        Connections {
            target: App
            function onResult(id, value) {
                if (id !== welcome.request) return
                welcome.request = -1
                if (value?.error) welcome.problem = String(value.error.message || value.error)
            }
        }
    }
}
