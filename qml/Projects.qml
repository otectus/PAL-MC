import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "Labels.js" as Labels

ColumnLayout {
    id:page
    objectName:"projectsPage"
    spacing:Theme.space2
    property var projects:[]
    property int requestId:-1
    property bool refreshPending:false
    property bool loaded:false
    property bool startAfterSave:false
    property string draftSessionName:""
    property string error:""
    readonly property int catalogRevision:App.state.sessionCatalogRevision||0
    readonly property bool connected:App.connected
    readonly property var filtered:projects.filter(p=>!search.text.trim()||(p.name+" "+p.cwd+" "+p.defaults.provider).toLowerCase().includes(search.text.trim().toLowerCase()))
    property bool showWorkflowsAction: false
    signal workflowsRequested()
    signal sessionActivated()
    signal projectRequested(string cwd,bool archived)
    function focusSearch(){search.forceActiveFocus()}
    function refresh(){
        if(!visible||!App.connected)return
        if(requestId>=0){refreshPending=true;return}
        requestId=App.rpc("projects.list",{})
    }
    function edit(project,thenStart,sessionName){startAfterSave=!!thenStart;draftSessionName=sessionName||"";editor.editProject(projects.find(p=>p.cwd===project.cwd)||project)}
    function start(project){
        const d=project.defaults,trait=(App.state.providerTraits||{})[d.provider]||({})
        const managedRoute=["local","api"].includes(trait.kind)
        if(!project.configured||(!d.trusted&&!App.state.settings?.bypassCliPermissions&&(!managedRoute||d.tools)))edit(project,true)
        else quick.start(project)
    }
    function newProjectSession(){if(filtered.length)start(filtered[Math.max(0,rows.currentIndex)]||filtered[0]);else edit({},false)}
    onVisibleChanged:if(visible)refresh()
    onConnectedChanged:if(connected)refresh()
    onCatalogRevisionChanged:refreshDelay.restart()
    Component.onCompleted:refresh()
    Timer { id:refreshDelay;interval:150;onTriggered:page.refresh() }
    // Keep working/unread counts current without querying on every streamed token.
    Timer { interval:5000;repeat:true;running:page.visible&&App.connected;onTriggered:page.refresh() }
    CPageHeader {
        CText { text:"Projects"; color: Theme.white; Accessible.role:Accessible.Heading;font.pixelSize:Theme.page;font.weight:Font.DemiBold;Layout.fillWidth:true }
        CButton { objectName:"openWorkflows"; visible:page.showWorkflowsAction;onDark:true; text:qsTr("Workflows"); iconName:"workflow"; quiet:true; onClicked:page.workflowsRequested() }
        CButton { objectName:"addProject";prominent: true;text:"Add project";iconName:"plus";enabled:App.connected;onClicked:page.edit({},false) }
    }
    CField {
        id:search;objectName:"projectSearch";Layout.fillWidth:true;placeholderText:"Find a project…";Accessible.name:"Find a project"
        onAccepted:if(page.filtered.length)page.projectRequested(page.filtered[0].cwd,page.filtered[0].sessions===0&&page.filtered[0].total>0)
        Keys.onDownPressed:{rows.forceActiveFocus();rows.currentIndex=0}
    }
    CText { visible:page.error.length>0;text:page.error;color:Theme.danger;font.pixelSize:Theme.secondary }
    CText { visible:!App.connected;text:"Reconnecting… Projects will refresh when PAL is connected.";color:Theme.amber;font.pixelSize:Theme.secondary }
    CText { visible:page.loaded&&!page.filtered.length;text:search.text.trim()?"No projects match this search.":"Add a project folder and save its defaults. Your existing session folders also appear here.";color:Theme.muted }
    ListView {
        id:rows;objectName:"projectRows";Layout.fillWidth:true;Layout.fillHeight:true;Layout.minimumHeight:Theme.rowDetailHeight
        clip:true;spacing:Theme.bevel;model:page.filtered;reuseItems:true;currentIndex:-1
        activeFocusOnTab:true;keyNavigationEnabled:true
        Accessible.role:Accessible.List;Accessible.name:"Projects"
        ScrollBar.vertical:CScrollBar{}
        delegate:CFrame {
            id:row
            required property var modelData
            required property int index
            width:rows.width-(rows.contentHeight>rows.height?Theme.minimumTarget:0);implicitHeight:width>=Theme.wideToolbar?Theme.worldHeight:Theme.composerNormal;radius:Theme.radiusCard
            readonly property bool chosen: row.ListView.isCurrentItem
            raised: false; pressedButton: chosen; border.width: Theme.hairline
            highlighted: Theme.original && chosen && rows.activeFocus
            color: chosen ? Theme.selected : Theme.surface
            border.color: chosen && rows.activeFocus ? Theme.white : Theme.subtle
            ProjectInfo { id: projectInfo; directory: row.modelData.cwd }
            RowLayout {
                anchors.fill:parent;anchors.margins:Theme.space2;spacing:Theme.space1
                CButton {
                    id:projectButton;objectName:"projectOpen_"+row.index;Layout.fillWidth:true;Layout.fillHeight:true
                    quiet:true;onDark: row.chosen
                    leftPadding: row.width>=Theme.wideToolbar ? Theme.avatarTileWidth + Theme.space5 : Theme.space2
                    rightPadding:Theme.space1;help:row.modelData.cwd;Accessible.name:"Open "+row.modelData.name+" sessions"
                    onClicked:{rows.currentIndex=row.index;page.projectRequested(row.modelData.cwd,row.modelData.sessions===0&&row.modelData.total>0)}
                    Rectangle {
                        visible: row.width >= Theme.wideToolbar
                        anchors.left: parent.left; anchors.leftMargin: Theme.space2; anchors.verticalCenter: parent.verticalCenter
                        width: Theme.avatarTileWidth; height: Theme.listHeight; clip: true
                        color: Theme.sky
                        Image {
                            readonly property string identity: row.modelData.cwd
                            readonly property int region: Array.from(identity).reduce((hash,c) => (hash*31+c.charCodeAt(0))>>>0,0) % 4
                            source: Theme.preferences.projectImages[identity] ? "file://" + Theme.preferences.projectImages[identity].split("/").map(encodeURIComponent).join("/") : Theme.art + "overworld-dusk.png"
                            height: parent.height * 2; width: height * 2
                            x: -(width-parent.width)*[.97,.1,.54,.82][region]
                            y: -(height-parent.height)*[.5,.14,.94,.68][region]
                        }
                        Rectangle { anchors.fill: parent; color: Theme.transparent; border.width: Theme.bevel; border.color: Theme.black }
                        CSprite { visible: row.modelData.favorite; sprite: "star"; anchors.right: parent.right; anchors.margins: Theme.space1; width: Theme.sprite; height: width }
                    }
                    contentItem:ColumnLayout {
                        spacing:Theme.space1
                        RowLayout {
                            Layout.fillWidth:true;spacing:Theme.space2
                            CIcon { visible:row.width<Theme.wideToolbar;name:row.modelData.favorite?"star":"projects";color:row.chosen ? (row.modelData.favorite ? Theme.gold : Theme.cyan) : row.modelData.favorite ? Theme.amber : Theme.accentText;Layout.preferredWidth:Theme.iconSize;Layout.preferredHeight:Theme.iconSize }
                            Text { text:row.modelData.name;textFormat:Text.PlainText;Layout.fillWidth:true;elide:Text.ElideRight;color:projectButton.ink;font.family:Theme.font;font.pixelSize:row.width >= Theme.wideToolbar ? Theme.navSize : Theme.section;font.weight:Font.DemiBold }
                        }
                        Text { text:row.modelData.cwd;textFormat:Text.PlainText;Layout.fillWidth:true;elide:Text.ElideMiddle;color:row.chosen?Theme.hint:Theme.muted;font.family:Theme.mono;font.pixelSize:Theme.secondary }
                        CText { visible: !!projectInfo.label; text: projectInfo.label; color: Theme.original && row.chosen ? Theme.cyan : Theme.accent; font.pixelSize: Theme.secondary; wrapMode: Text.NoWrap; elide: Text.ElideRight }
                        Text {
                            text:(row.modelData.sessions?row.modelData.sessions+" session"+(row.modelData.sessions===1?"":"s"):row.modelData.total?row.modelData.total+" archived":"No sessions")+(row.modelData.active?" · "+row.modelData.active+" active":"")+(row.modelData.unread?" · "+row.modelData.unread+" unread":"")+(!row.modelData.configured?" · Set defaults":" · "+Labels.provider(row.modelData.defaults.provider))
                            Layout.fillWidth:true;elide:Text.ElideRight;color:row.chosen?Theme.white:row.modelData.unread?Theme.accentText:Theme.muted;font.family:Theme.font;font.pixelSize:row.width >= Theme.wideToolbar ? Theme.body : Theme.caption
                        }
                    }
                }
                CButton {
                    objectName:"projectSettings_"+row.index;implicitWidth:Theme.tabHeight;implicitHeight:Theme.tabHeight
                    help:"Settings for "+row.modelData.name;Accessible.name:help;enabled:App.connected
                    iconName:"settings";spriteIcon:true
                    onClicked:{rows.currentIndex=row.index;page.edit(row.modelData,false)}
                }
                CButton {
                    objectName:"projectNew_"+row.index;implicitWidth:Theme.tabHeight;implicitHeight:Theme.tabHeight
                    help:"New session in "+row.modelData.name;Accessible.name:help;enabled:App.connected
                    iconName:"plus"
                    onClicked:{rows.currentIndex=row.index;page.start(row.modelData)}
                }
            }
        }
        Keys.onReturnPressed:if(currentIndex>=0)page.projectRequested(page.filtered[currentIndex].cwd,page.filtered[currentIndex].sessions===0&&page.filtered[currentIndex].total>0)
        Keys.onEnterPressed:if(currentIndex>=0)page.projectRequested(page.filtered[currentIndex].cwd,page.filtered[currentIndex].sessions===0&&page.filtered[currentIndex].total>0)
    }
    CText { visible:page.height>350;text:"Favorites first · Ctrl+N starts a session in the selected project";color:Theme.muted;font.pixelSize:Theme.caption }
    NewSession {
        id:editor;objectName:"projectSettingsDialog";projectSettings:true
        onProjectSaved:value=>{page.refresh();if(page.startAfterSave)quick.start(Object.assign({},value,{configured:true}),page.draftSessionName)}
    }
    ProjectSession { id:quick;onSessionOpened:page.sessionActivated();onSettingsRequested:(value,name)=>page.edit(value,true,name) }
    Connections {
        target:App
        function onResult(id,value){
            if(id!==page.requestId)return
            page.requestId=-1;page.loaded=true
            if(value?.error)page.error=value.error
            else{
                page.error=""
                if(JSON.stringify(page.projects)!==JSON.stringify(value.projects||[])){
                    const selected=page.filtered[rows.currentIndex]?.cwd
                    page.projects=value.projects||[]
                    rows.currentIndex=Math.max(page.filtered.length?0:-1,page.filtered.findIndex(p=>p.cwd===(selected||App.session.cwd)))
                }
            }
            if(page.refreshPending){page.refreshPending=false;page.refresh()}
        }
    }
}
