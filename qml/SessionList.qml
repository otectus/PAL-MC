import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "Labels.js" as Labels
import "TimeText.js" as TimeText
import "UsageLimit.js" as UsageLimit

ColumnLayout {
    id:list
    property bool compact:false
    readonly property bool dense: !compact && WorkbenchState.layout.denseSessions
    readonly property string grouping: compact ? "Recent" : WorkbenchState.layout.sessionGrouping
    property string provider: ""
    property bool selecting: false
    property var checkedIds: []
    function selectRow(id) {
        checkedIds = checkedIds.includes(id) ? checkedIds.filter(key=>key!==id) : checkedIds.concat([id])
    }
    function groupName(row) {
        if (compact || grouping==="Custom") return ""
        if (row.pinned) return "Pinned"
        if (grouping==="Project") return row.cwd || "No project"
        const date = new Date(row.updated)
        return date.toDateString() === new Date(now).toDateString() ? "Today" : date.toLocaleDateString(Qt.locale(),Locale.LongFormat)
    }
    function compareRows(a,b) {
        if (grouping==="Custom") {
            const order = WorkbenchState.layout.sessionOrder
            const i=order.indexOf(a.id), j=order.indexOf(b.id)
            return (i<0?order.length:i)-(j<0?order.length:j)
        }
        return Number(!!b.pinned)-Number(!!a.pinned) || (grouping==="Project" && !a.pinned ? (a.cwd||"").localeCompare(b.cwd||"") : 0) || b.updated-a.updated
    }
    function reorder(delta) {
        const keys = filtered.map(s=>s.id), at = keys.indexOf(contextSessionId)
        if (at < 0 || at+delta < 0 || at+delta >= keys.length) return
        keys.splice(at+delta,0,keys.splice(at,1)[0])
        WorkbenchState.layout.sessionOrder = keys.concat(WorkbenchState.layout.sessionOrder.filter(key=>!keys.includes(key)))
        WorkbenchState.layout.sessionGrouping = "Custom"
    }
    onProviderChanged: { checkedIds=[]; refresh(true) }
    onSelectedFilterChanged: checkedIds=[]
    onSelectingChanged: checkedIds=[]
    RpcClient { id: batch }
    function applyBatch(action) {
        const ids = checkedIds.slice()
        error = ""
        function next() {
            const id = ids.shift()
            if (!id) { selecting=false; refresh(true); return }
            const row = sessionById(id)
            if (!row.id) { error="The selection changed. Review the remaining sessions."; refresh(true); return }
            const remove = action==="delete"
            const method = remove ? (row.temporary ? "session.discardTemporary" : "session.delete") : "session.organize"
            batch.call(method,remove ? {id,confirmed:true} : {id,archived:!row.archived,expectedRevision:row.revision},result=>{
                if (result.error) { error=String(result.error.message||result.error); refresh(true); return }
                checkedIds=checkedIds.filter(key=>key!==id)
                if (remove && App.selectedId===id) App.select("")
                next()
            })
        }
        next()
    }
    property double now: Date.now()
    Timer { interval: 60000; repeat: true; running: list.visible; onTriggered: list.now = Date.now() }
    function relativeTime(updated) {
        if (!updated) return ""
        const minutes = Math.max(0, Math.floor((now - new Date(updated).getTime()) / 60000))
        return minutes < 1 ? "now" : minutes < 60 ? minutes+"m" : minutes < 1440 ? Math.floor(minutes/60)+"h" : Math.floor(minutes/1440)+"d"
    }
    function showHistory() { historyDialog.open() }
    function stateText(session) {
        if (pendingInputCount(session)) return "Approval needed"
        if (session.error || session.status === "failed") return "Failed"
        if (session.status !== "idle" || session.mode === "linked" || session.pendingUpdates) return statusLabel(session)
        return session.unread && App.selectedId !== session.id ? "Unread" : ""
    }
    property bool managingFolders: false
    property bool activeOnly:false
    property string selectedFilter:"all"
    property bool projectArchived:false
    property var remoteSessions:[]
    property bool remoteLoaded:false
    property var nextPage:null
    property int totalSessions:App.state.sessionCount||(App.state.sessions||[]).length
    property int listRequest:-1
    property bool loadingMore:false
    property int catalogSeen:-1
    property int catalogRequested:-1
    property string loadedQuery: ""
    property string requestedQuery: ""
    property int requestedDepth: 0
    property var pendingRows: []
    property real savedOffset: -1
    Timer { id:catalogRefresh;interval:100;onTriggered:list.refresh(true) }
    property var organizeRequests:({})
    property var history:[]
    property int historyRequest:-1
    property bool historyLoaded:false
    property string error:""
    property string catalogError:""
    property bool retryAppend:false
    readonly property bool brokerOnline:App.connected
    onBrokerOnlineChanged:if(brokerOnline && visible)catalogRefresh.restart()
    property string contextSessionId:""
    property string folderSessionId:""
    readonly property var contextSession:sessionById(contextSessionId)
    function sessionById(id){return sourceSessions.find(session=>session.id===id)||(App.state.sessions||[]).find(session=>session.id===id)||({})}
    function openSessionMenu(session,source,x,y){
        if(!session?.id)return
        contextSessionId=session.id
        const position=source.mapToItem(list,x,y)
        sessionMenu.popup(list,position)
    }
    function contextKey(event,session,source){
        if(event.key===Qt.Key_Menu||(event.key===Qt.Key_F10&&(event.modifiers&Qt.ShiftModifier))){
            openSessionMenu(session,source,source.width/2,source.height/2);event.accepted=true
        }
    }
    signal createRequested()
    signal sessionActivated()

    readonly property var folders:(App.state.folders||[]).slice().sort((a,b)=>String(a.name).localeCompare(String(b.name)))
    readonly property var sourceSessions:remoteLoaded?remoteSessions.map(remote=>{
        const live=(App.state.sessions||[]).find(session=>session.id===remote.id)
        return live?Object.assign({},remote,live):remote
    }):(App.state.sessions||[])
    readonly property var projects:Array.from(new Set(sourceSessions.map(session=>session.cwd).concat(selectedFilter.startsWith("project:")?[selectedFilter.substring(8)]:[]).filter(path=>!!path))).sort()
    readonly property var filterOptions:[
        {id:"all",label:"All sessions"},{id:"unread",label:"Unread"},{id:"working",label:"Working"},{id:"pinned",label:"Pinned"},
        {id:"unfiled",label:"Unfiled"},{id:"archived",label:"Archived"}
    ].concat(projects.map(path=>({id:"project:"+path,label:"Project · "+projectName(path),value:path})))
     .concat(folders.map(folder=>({id:"folder:"+folder.id,label:"Folder · "+folder.name,value:folder.id})))
    readonly property var filtered:sourceSessions.filter(session=>{
        const query=filter.text.trim().toLowerCase()
        const matches=!query||(String(session.title||"")+" "+String(session.cwd||"")+" "+String(session.provider||"")).toLowerCase().indexOf(query)>=0
        const working=["starting","working","waiting","stopping"].indexOf(session.status)>=0
        return (!provider||session.provider===provider)&&matches&&(selectedFilter!=="unread"||session.unread===true)&&(!activeOnly||working)&&(selectedFilter!=="working"||working)
    }).sort(compareRows)

    ListModel { id:sessionRows;dynamicRoles:true }
    property bool rowsReady:false
    function syncRows(){
        if(!rowsReady)return
        const desired=filtered
        for(let i=0;i<desired.length;i++){
            let found=-1
            for(let j=i;j<sessionRows.count;j++)if(sessionRows.get(j).sessionKey===desired[i].id){found=j;break}
            if(found<0)sessionRows.insert(i,{sessionKey:desired[i].id,entry:desired[i],sectionName:groupName(desired[i])})
            else {if(found!==i)sessionRows.move(found,i,1);sessionRows.setProperty(i,"entry",desired[i]);sessionRows.setProperty(i,"sectionName",groupName(desired[i]))}
        }
        if(sessionRows.count>desired.length)sessionRows.remove(desired.length,sessionRows.count-desired.length)
    }
    onFilteredChanged:syncRows()
    onGroupingChanged:syncRows()
    function projectName(path) {
        const pieces=String(path).split("/").filter(part=>part.length>0)
        return pieces.length?pieces[pieces.length-1]:path
    }
    function focusSearch(){filter.forceActiveFocus()}
    function setFilter(id){selectedFilter=id;projectArchived=false;activeOnly=id==="working";refresh(true)}
    // Deleting the folder being viewed shows every session again instead of an empty, mislabelled list.
    onFoldersChanged:if(App.connected&&selectedFilter.startsWith("folder:")&&!folders.some(folder=>"folder:"+folder.id===selectedFilter))setFilter("all")
    function selectProject(cwd,archived){filter.text="";selectedFilter="project:"+cwd;projectArchived=!!archived;activeOnly=false;refresh(true);focusSearch()}
    function selectFolder(id){setFilter("folder:"+id)}
    function requestParams(before) {
        const params={limit:compact?24:60,previews:!compact}
        if (provider) params.provider=provider
        const query=filter.text.trim()
        if(query)params.filter=query
        if(before)params.before=before
        params.archived=selectedFilter==="archived"||(selectedFilter.startsWith("project:")&&projectArchived)
        if(selectedFilter==="unread")params.unread=true
        if(selectedFilter==="pinned")params.pinned=true
        else if(selectedFilter==="unfiled")params.folderId=null
        else if(selectedFilter.startsWith("folder:"))params.folderId=selectedFilter.substring(7)
        else if(selectedFilter.startsWith("project:"))params.cwd=selectedFilter.substring(8)
        return params
    }
    function refresh(reset) {
        if(!App.connected)return
        if(reset===undefined)reset=true
        catalogError=""
        if(reset){nextPage=null;loadingMore=false}
        else if(!nextPage||listRequest>=0)return
        const params=requestParams(reset?null:nextPage)
        requestedQuery=JSON.stringify(requestParams(null))
        // On return from Chat keep loaded pages and their delegates alive until
        // the same depth has been refreshed with a consistent broker cursor.
        requestedDepth=reset && requestedQuery===loadedQuery ? remoteSessions.length : 0
        pendingRows=[]
        params.limit=Math.min(200,Math.max(params.limit,requestedDepth))
        const request=App.rpc("sessions.list",params)
        if(request<0)return
        listRequest=request;loadingMore=!reset;catalogRequested=App.state.sessionCatalogRevision||0
    }
    function activate(session) {
        if(!session?.id)return
        if (selecting) { if (!batch.busy) selectRow(session.id); return }
        if (!compact) savedOffset=sessionViewport.contentY-sessionViewport.originY
        App.selectedId=session.id
        App.rpc("session.read",{id:session.id})
        App.rpc("navigation.record",{id:"session:"+session.id})
        sessionActivated()
    }
    function organize(session,patch) {
        if(!session?.id)return
        error=""
        const params=Object.assign({id:session.id},patch)
        if(session.revision!==undefined)params.expectedRevision=session.revision
        const request=App.rpc("session.organize",params)
        if(request<0)return
        const pending=Object.assign({},organizeRequests);pending[request]=session.id;organizeRequests=pending
    }
    function activeAgentCount(session){return(session.agents||[]).filter(agent=>["starting","running","waiting"].indexOf(agent.status)>=0).length}
    function pendingInputCount(session){return(App.state.approvals||[]).filter(approval=>approval.sessionId===session.id).length}
    // Results of delegated sessions that this conversation has not been told about yet.
    function statusLabel(session) {
        const waiting=session.pendingUpdates||0
        // Paused at the provider's usage limit: say when it resumes rather than "interrupted".
        const limited=UsageLimit.status(session,Date.now(),TimeText.twelveHours(App.state.settings?.time?.clockFormat||"system"),Qt.locale().amText,Qt.locale().pmText)
        return (limited&&!pendingInputCount(session)?limited:activityLabel(session))+(waiting?" · "+waiting+(waiting===1?" result waiting":" results waiting"):"")
    }
    function activityLabel(session) {
        const pending=pendingInputCount(session),active=activeAgentCount(session)
        if(pending)return pending===1?"waiting for input":pending+" inputs needed"
        if(active)return active===1?"1 subagent active":active+" subagents active"
        switch(session.activity){
        case"recalling":return"recalling memory";case"thinking":return"thinking";case"speaking":return"responding";case"working":return"using tools"
        case"delegating":return"delegating";case"waitingForAgents":return"waiting for subagents"
        case"compacting":return"compacting context";case"planning":return"planning"
        default:return session.mode==="linked"&&session.status==="idle"?"linked terminal":session.status
        }
    }

    spacing:compact ? Theme.space2 : Theme.space3
    RowLayout {
        Layout.fillWidth:true
        Layout.preferredHeight: list.compact ? Theme.minimumTarget : Theme.header
        Layout.bottomMargin: list.compact ? 0 : Theme.gutter
        CText { text:list.compact?"Recent sessions":"Sessions";Accessible.role:Accessible.Heading;color:list.compact?Theme.muted:Theme.white;font.pixelSize:list.compact?Theme.secondary:Theme.page;font.weight:Font.DemiBold }
        Text { visible:list.compact;text:list.totalSessions;color:Theme.muted;font.family:Theme.font;font.pixelSize:Theme.caption }
        CButton { visible:!list.compact;objectName:"newSession";text:"New session";iconName:"plus";prominent:true;onClicked:list.createRequested() }
    }
    RowLayout {
        visible: !list.compact && list.width >= Theme.toolbarBreakpoint && list.height >= Theme.formBreakpoint
        Layout.fillWidth: true
        spacing: 0
        Repeater {
            model: list.filterOptions.filter(option => ["all","unread","working","pinned","archived"].includes(option.id))
            CButton {
                required property var modelData
                Layout.fillWidth: true; Layout.preferredWidth: 1
                objectName: "sessionFilter_" + modelData.id
                implicitHeight: Theme.tabHeight
                font.pixelSize: Theme.section
                tab: true; primary: list.selectedFilter === modelData.id
                text: modelData.id === "all" ? qsTr("All") : modelData.label
                Accessible.selected: primary
                onClicked: list.setFilter(modelData.id)
            }
        }
    }
    CField {
        id:filter;objectName:list.compact?"sidebarSessionSearch":"sessionSearch"
        implicitHeight:list.compact ? Theme.compactHeight : Theme.controlHeight; placeholderText:"Find a session…";Layout.fillWidth:true;Accessible.name:"Find a session"
        onTextChanged:{list.checkedIds=[];searchDelay.restart()}
        onAccepted:if(list.filtered.length)list.activate(list.filtered[0])
        Keys.onDownPressed:event=>{sessionViewport.currentIndex=Math.max(0,sessionViewport.currentIndex);sessionViewport.forceActiveFocus();event.accepted=true}
    }
    Timer { id:searchDelay;interval:220;onTriggered:list.refresh(true) }
    RowLayout {
        visible:!list.compact;Layout.fillWidth:true;spacing:Theme.space2
        CComboBox {
            id:filterPicker;objectName:"sessionFilter";Layout.fillWidth:true
            model:list.filterOptions;textRole:"label";Accessible.name:"Filter sessions"
            currentIndex:Math.max(0,list.filterOptions.findIndex(option=>option.id===list.selectedFilter))
            onActivated:if(currentIndex>=0)list.setFilter(list.filterOptions[currentIndex].id)
        }
        CButton {
            visible:list.folders.length>0;objectName:"manageFolders";iconName:"settings";text:"";quiet:true;primary:list.managingFolders
            help:"Manage folders";Accessible.name:"Manage folders";Accessible.expanded:list.managingFolders
            onClicked:list.managingFolders=!list.managingFolders
        }
        CButton { objectName:"createFolder";text:"New folder";iconName:"plus";onClicked:folderDialog.createFolder() }
    }
    RowLayout {
        visible:!list.compact&&list.managingFolders&&list.folders.length>0;Layout.fillWidth:true;spacing:Theme.space2
        CComboBox { id:folderPicker;objectName:"folderPicker";Layout.fillWidth:true;model:list.folders;textRole:"name";Accessible.name:"Folder to manage" }
        CButton { text:"Rename";enabled:folderPicker.currentIndex>=0;onClicked:folderDialog.renameFolder(list.folders[folderPicker.currentIndex]) }
        CButton { text:"Delete";danger:true;enabled:folderPicker.currentIndex>=0;onClicked:folderDialog.deleteFolder(list.folders[folderPicker.currentIndex]) }
    }
    CCheckBox { visible:!list.compact&&list.selectedFilter.startsWith("project:");text:"Show archived sessions in this project";checked:list.projectArchived;onClicked:{list.projectArchived=checked;list.refresh(true)} }
    RowLayout {
        visible: !list.compact; Layout.fillWidth: true; spacing: Theme.space1
        CComboBox {
            objectName: "sessionProviderFilter"; Layout.fillWidth: true; Layout.minimumWidth: 0
            model: [{id:"",label:"All providers"}].concat(Object.keys(App.state.providerTraits||{}).map(id=>({id,label:Labels.provider(id)})))
            textRole: "label"; valueRole: "id"; Accessible.name: "Filter by provider"
            currentIndex: Math.max(0,model.findIndex(item=>item.id===list.provider))
            onActivated: list.provider=currentValue
        }
        CComboBox {
            objectName: "sessionGrouping"; Layout.fillWidth: true; Layout.minimumWidth: 0
            model: ["Date","Project","Custom"]; Accessible.name: "Group sessions by"
            currentIndex: model.indexOf(list.grouping)
            onActivated: WorkbenchState.layout.sessionGrouping=currentText
        }
        CButton {
            text: list.width>=Theme.fullToolbar ? "Compact" : ""; iconName: "filter"; help: "Compact sessions"
            primary: list.dense; Accessible.checked: primary
            onClicked: WorkbenchState.layout.denseSessions = !list.dense
        }
        CButton { text: list.selecting ? "Done" : "Select"; enabled: !batch.busy; onClicked: list.selecting=!list.selecting }
    }
    RowLayout {
        visible: list.selecting; Layout.fillWidth: true; enabled: list.checkedIds.length > 0 && !batch.busy && App.connected
        CText { text: list.checkedIds.length + " selected" }
        CButton { text: list.selectedFilter==="archived" || list.projectArchived ? "Unarchive" : "Archive"; onClicked: list.applyBatch("archive") }
        CButton { text: "Delete…"; danger: true; onClicked: confirmBatch.open() }
    }
    CDialog {
        id: confirmBatch; accessibleTitle: "Delete selected sessions"
        CText { text: "Delete " + list.checkedIds.length + " sessions and their drafts, attachments and transcripts? This cannot be undone." }
        CButton { text: "Cancel"; onClicked: confirmBatch.close() }
        CButton { text: "Delete selected sessions"; danger: true; onClicked: {confirmBatch.close(); list.applyBatch("delete")} }
    }
    ListView {
        id:sessionViewport
        objectName:list.compact?"sidebarSessionList":"sessionList"
        Layout.fillWidth:true;Layout.fillHeight:true;Layout.minimumHeight:Theme.rowDetailHeight
        clip:true;spacing:Theme.space1;boundsBehavior:Flickable.StopAtBounds
        activeFocusOnTab:true;keyNavigationEnabled:true
        Accessible.role:Accessible.List;Accessible.name:"Sessions"
        Accessible.description:"Use Up and Down to choose a session, Enter to open it, or Right Arrow for its actions."
        ScrollBar.vertical:CScrollBar{}
        model:sessionRows
        section.property: list.compact ? "" : "sectionName"
        section.delegate: Text {
            required property string section
            text: section; textFormat: Text.PlainText
            width: sessionViewport.width; elide: Text.ElideMiddle
            topPadding: section ? Theme.space3 : 0; bottomPadding: section ? Theme.space1 : 0
            color: Theme.accent; font.family: Theme.font; font.pixelSize: Theme.secondary
        }
        Keys.onUpPressed:event=>{currentIndex=Math.max(0,currentIndex-1);positionViewAtIndex(currentIndex,ListView.Contain);event.accepted=true}
        Keys.onDownPressed:event=>{currentIndex=Math.min(count-1,currentIndex+1);positionViewAtIndex(currentIndex,ListView.Contain);event.accepted=true}
        Keys.onReturnPressed:event=>{if(currentIndex>=0)list.activate(list.filtered[currentIndex]);event.accepted=true}
        Keys.onEnterPressed:event=>{if(currentIndex>=0)list.activate(list.filtered[currentIndex]);event.accepted=true}
        Keys.onRightPressed:event=>{if(currentItem){currentItem.focusActions();event.accepted=true}}
        Keys.onPressed:event=>{if(currentItem)list.contextKey(event,currentItem.modelData,currentItem)}
        delegate:Item {
            id:sessionDelegate
            required property var entry
            property var modelData:entry
            required property int index
            property bool actionsRevealed:false
            function focusActions(){actionsRevealed=true;Qt.callLater(()=>sessionMore.forceActiveFocus(Qt.TabFocusReason))}
            function moveActions(step){
                sessionViewport.currentIndex=Math.max(0,Math.min(sessionViewport.count-1,index+step))
                sessionViewport.positionViewAtIndex(sessionViewport.currentIndex,ListView.Contain)
                Qt.callLater(()=>{if(sessionViewport.currentItem)sessionViewport.currentItem.focusActions()})
            }
            readonly property bool keyboard: sessionViewport.activeFocus && sessionViewport.currentIndex===index
            readonly property string stateLabel: list.stateText(modelData)
            width: sessionViewport.width - (sessionViewport.contentHeight > sessionViewport.height ? Theme.minimumTarget : 0)
            height: Math.max(list.compact || list.dense ? Theme.rowDetailHeight : Theme.listHeight,sessionRow.topPadding+sessionRow.implicitContentHeight+sessionRow.bottomPadding)
            CButton {
                id:sessionRow
                objectName:"session_"+sessionDelegate.modelData.id
                anchors.left:parent.left;anchors.right:parent.right;anchors.top:parent.top
                height:sessionDelegate.height
                leftPadding: list.compact ? (Theme.original ? Theme.space3 : Theme.space6) : list.dense || list.width < Theme.compactPane ? Theme.space3 : Theme.thumbWidth
                rightPadding: Theme.space2
                topPadding: Theme.space2
                background: CFrame {
                    raised: false
                    pressedButton: sessionRow.primary || sessionRow.down
                    color: textured ? sessionRow.selectedFill : sessionRow.primary ? Theme.recent
                         : sessionRow.hovered ? Theme.hoverRow : Theme.transparent
                    highlighted: sessionDelegate.keyboard
                    border.width: 0
                }
                readonly property bool inverse: Theme.original && (primary || hovered || down)
                PixelGlyph {
                    visible: list.compact && !Theme.original; name: "chat"; x: Theme.space2; y: Theme.space3
                    width: Theme.iconSmall; height: width
                    ink: sessionRow.primary ? Theme.accent : Theme.faint
                }
                CTip { visible: sessionDelegate.keyboard; text: sessionRow.help }
                CFrame {
                    visible: !list.compact && !list.dense && list.width >= Theme.compactPane
                    x: Theme.gutter; anchors.verticalCenter: parent.verticalCenter
                    height: Theme.rowDetailHeight; width: height; recessed: true
                    CSprite {
                        anchors.fill: parent; anchors.margins: Theme.space2
                        sprite: sessionDelegate.modelData.pinned ? "pin" : sessionDelegate.modelData.status === "working" ? "bolt" : "sessions"
                    }
                }
                Rectangle { visible: !list.compact && !sessionRow.background.textured; width: parent.width; height: Theme.hairline; color: Theme.subtle }
                bottomPadding:list.compact?Theme.space2:Theme.space3
                activeFocusOnTab:false;focusPolicy:Qt.NoFocus
                text:sessionDelegate.modelData.title||"Untitled session";quiet:true
                primary:list.selecting?list.checkedIds.includes(sessionDelegate.modelData.id):App.selectedId===sessionDelegate.modelData.id
                help:(sessionDelegate.modelData.title||"Untitled session")+"\n"+Labels.provider(sessionDelegate.modelData.provider)+" · "+list.statusLabel(sessionDelegate.modelData)+"\n"+(sessionDelegate.modelData.cwd||"")
                Accessible.name:(sessionDelegate.modelData.title||"Untitled session")+", "+Labels.provider(sessionDelegate.modelData.provider)+", "+list.statusLabel(sessionDelegate.modelData)
                Accessible.selected:primary
                onClicked:{sessionViewport.currentIndex=sessionDelegate.index;list.activate(sessionDelegate.modelData)}
                Keys.onPressed:event=>list.contextKey(event,sessionDelegate.modelData,sessionRow)
                MouseArea {
                    anchors.fill:parent;acceptedButtons:Qt.RightButton
                    onClicked:mouse=>list.openSessionMenu(sessionDelegate.modelData,sessionRow,mouse.x,mouse.y)
                }
                contentItem:ColumnLayout {
                    spacing:Theme.space1
                    RowLayout {
                        Layout.fillWidth:true;spacing:Theme.space2
                        CIcon { visible:list.selecting; name:sessionRow.primary?"check":"plus"; color:sessionRow.inverse ? Theme.white : Theme.accent }
                        Text { objectName:"sessionPin_"+sessionDelegate.modelData.id;visible:sessionDelegate.modelData.pinned===true;text:"★";color:sessionRow.inverse || sessionRow.primary ? Theme.gold : Theme.amber;font.pixelSize:Theme.body;Accessible.ignored:true }
                        Text { objectName:"sessionTitle_"+sessionDelegate.modelData.id;Layout.fillWidth:true;Layout.minimumWidth:0;text:(sessionDelegate.modelData.unread&&!sessionRow.primary?"• ":"")+(sessionDelegate.modelData.title||"Untitled session");maximumLineCount:2;wrapMode:Text.Wrap;elide:Text.ElideRight;color:sessionRow.inverse ? Theme.white : Theme.original || sessionRow.primary || sessionRow.hovered ? Theme.text : Theme.muted;font.family:Theme.font;font.pixelSize:list.compact || Theme.original ? Theme.body : Theme.navSize;font.weight:Font.Medium;textFormat:Text.PlainText }

                        Text {
                            visible: !list.compact && list.width >= Theme.wideToolbar && !!sessionDelegate.modelData.updated
                            text: visible ? new Date(sessionDelegate.modelData.updated).toLocaleString(Qt.locale(), Locale.ShortFormat) : ""
                            color: sessionRow.inverse || sessionRow.primary ? Theme.hint : Theme.muted
                            font.family: Theme.font; font.pixelSize: Theme.secondary
                        }
                        Item {
                            // Keep the action's layout slot even while its compact presentation is hidden.
                            // Otherwise hover changes both the title width and this row's implicit height.
                            Layout.preferredWidth:list.compact?Theme.minimumTarget:Theme.tabHeight
                            Layout.preferredHeight:list.compact?Theme.minimumTarget:Theme.controlHeight
                            CButton {
                                id:sessionMore
                                anchors.fill:parent
                                visible:!list.compact || sessionDelegate.actionsRevealed || sessionDelegate.keyboard || sessionRow.hovered || sessionRow.activeFocus || activeFocus;objectName:"sessionMore_"+sessionDelegate.modelData.id
                                activeFocusOnTab:false
                                leftPadding:Theme.space2;rightPadding:Theme.space2
                                help:"Rename, organize or delete";Accessible.name:"Actions for "+(sessionDelegate.modelData.title||"Untitled session")
                                quiet: true; onDark:sessionRow.inverse; iconName: "more"
                                onActiveFocusChanged:if(!activeFocus)sessionDelegate.actionsRevealed=false
                                onClicked:{const corner=mapToItem(sessionRow,0,height);list.openSessionMenu(sessionDelegate.modelData,sessionRow,corner.x,corner.y)}
                                Keys.onLeftPressed:event=>{sessionViewport.forceActiveFocus(Qt.BacktabFocusReason);event.accepted=true}
                                Keys.onEscapePressed:event=>{sessionViewport.forceActiveFocus(Qt.BacktabFocusReason);event.accepted=true}
                                Keys.onUpPressed:event=>{sessionDelegate.moveActions(-1);event.accepted=true}
                                Keys.onDownPressed:event=>{sessionDelegate.moveActions(1);event.accepted=true}
                            }
                        }
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: Theme.space1
                        Text {
                            objectName: "sessionStatus_"+sessionDelegate.modelData.id
                            Layout.fillWidth: true; Layout.minimumWidth: 0
                            text: [sessionDelegate.stateLabel,list.projectName(sessionDelegate.modelData.cwd||""),!list.compact && sessionDelegate.modelData.archived ? "Archived":""].filter(Boolean).join(" · ")
                            textFormat: Text.PlainText; elide: Text.ElideRight
                            color: sessionRow.inverse ? (sessionDelegate.stateLabel ? Theme.gold : Theme.hint) : sessionDelegate.stateLabel ? Theme.amber : Theme.muted
                            font.family: Theme.font; font.pixelSize: Theme.caption
                        }
                        Text {
                            text: Labels.provider(sessionDelegate.modelData.provider)
                            visible: !list.compact || (list.width >= Theme.sidebarMinimum && !sessionDelegate.stateLabel)
                            color: sessionRow.inverse ? Theme.hint : Theme.muted; font.family: Theme.font; font.pixelSize: Theme.caption
                        }
                        Text {
                            text: "· " + list.relativeTime(sessionDelegate.modelData.updated)
                            visible: list.compact && !!sessionDelegate.modelData.updated
                            color: sessionRow.inverse ? Theme.hint : Theme.muted; font.family: Theme.font; font.pixelSize: Theme.caption
                        }
                    }
                    CText {
                        visible: !list.compact && !list.dense && !!sessionDelegate.modelData.preview
                        text: sessionDelegate.modelData.preview || ""; wrapMode: Text.NoWrap; elide: Text.ElideRight
                        color: sessionRow.inverse ? Theme.white : Theme.text; font.pixelSize: Theme.secondary
                    }
                    Text { objectName:"sessionPath_"+sessionDelegate.modelData.id;visible:!list.compact&&!list.dense;Layout.fillWidth:true;Layout.minimumWidth:0;elide:Text.ElideMiddle;text:sessionDelegate.modelData.cwd||"";color:sessionRow.inverse || sessionRow.primary?Theme.hint:Theme.muted;font.family:Theme.mono;font.pixelSize:Theme.caption;textFormat:Text.PlainText }
                }
            }

        }
        CText {
            visible:!list.filtered.length&&list.listRequest<0;width:parent.width-Theme.space3;anchors.top:parent.top;anchors.topMargin:Theme.space3
            text:filter.text?"No sessions match your search.":list.selectedFilter==="working"?"All caught up. No sessions are working.":"No sessions in this view."
            color:Theme.muted;font.pixelSize:Theme.secondary
        }
        footer: CButton {
            objectName: list.compact ? "sidebarLoadMore" : "sessionLoadMore"
            // Local filtering updates before the debounced broker query. Only
            // offer the cursor that belongs to the current search and revision.
            visible: list.nextPage !== null && !searchDelay.running && !catalogRefresh.running
                     && list.loadedQuery === JSON.stringify(list.requestParams(null))
                     && list.catalogSeen === (App.state.sessionCatalogRevision || 0)
            height: visible ? implicitHeight : 0
            width: sessionViewport.width - Theme.minimumTarget
            text: list.loadingMore ? "Loading…" : "Load more"
            enabled: list.listRequest < 0
            onClicked: list.refresh(false)
        }
    }
    CText { visible:list.listRequest>=0&&list.filtered.length===0;text:"Loading sessions…";color:Theme.muted;font.pixelSize:Theme.secondary }
    RowLayout {
        visible: list.catalogError.length > 0
        Layout.fillWidth: true
        CText {
            Layout.fillWidth: true
            text: list.catalogError
            color: Theme.muted
            font.pixelSize: Theme.secondary
            Accessible.role: Accessible.AlertMessage
        }
        CButton { text:qsTr("Retry");quiet:true;enabled:App.connected && list.listRequest<0;onClicked:list.refresh(!list.retryAppend) }
    }
    CText { visible:list.error.length>0;text:list.error;color:Theme.danger;font.pixelSize:Theme.secondary }
    CButton {
        objectName: list.compact ? "sidebarImport" : "importTerminal"
        Layout.fillWidth: true; quiet: !Theme.original; iconName: "terminal"; alignLeft: list.compact
        font.pixelSize: Theme.secondary; text: "Import terminal session"
        help: "Continue a completed Codex, Claude or AntiGravity conversation"
        onClicked: list.showHistory()
    }
    CDialog {
        id: historyDialog
        accessibleTitle: qsTr("Import terminal session")
        CText { text: historyDialog.accessibleTitle; font.pixelSize: Theme.title; font.family: Theme.heading }
        CText { visible:!!list.error; text:list.error; color:Theme.danger }
        CText { text:list.historyRequest>=0?"Loading history…":list.historyLoaded&&!list.history.length?"No sessions were found for this provider.":"Continue a completed conversation.";color:Theme.muted;font.pixelSize:Theme.caption }
        RowLayout {
            Layout.fillWidth:true;spacing:Theme.space2
            CButton { objectName:"historyCodex"; text:"Codex";Layout.fillWidth:true;enabled:list.historyRequest<0&&App.connected;onClicked:{list.error="";list.history=[];list.historyLoaded=false;list.historyRequest=App.rpc("session.history",{provider:"codex"})} }
            CButton { text:"Claude";Layout.fillWidth:true;enabled:list.historyRequest<0&&App.connected;onClicked:{list.error="";list.history=[];list.historyLoaded=false;list.historyRequest=App.rpc("session.history",{provider:"claude"})} }
            CButton { text:"AntiGravity";Layout.fillWidth:true;enabled:list.historyRequest<0&&App.connected;onClicked:{list.error="";list.history=[];list.historyLoaded=false;list.historyRequest=App.rpc("session.history",{provider:"antigravity"})} }
        }
        PageScroll { visible:list.history.length>0;Layout.fillWidth:true;Layout.preferredHeight:Math.min(Theme.editorTall,list.height*.35);Repeater { model:list.history;CActionRow { required property var modelData; required property int index; objectName:"historyEntry_"+index;Layout.fillWidth:true;text:modelData.title;detail:modelData.cwd||"Continue this conversation";onClicked:{historyDialog.close();importSession.imported=modelData;importSession.open()} } } }
    }
    CMenu {
        id:sessionMenu;objectName:"sessionContextMenu";parent:list;focus:true
        delegate:CMenuItem { objectName:subMenu===folderMenu?"sessionContextFolderMenuItem":"" }
        enabled:App.connected&&!!list.contextSession.id
        CMenuItem { objectName:"sessionContextOpen";text:"Open conversation";onTriggered:list.activate(list.contextSession) }
        CMenuItem { visible: !list.compact; text:"Move up"; enabled:list.filtered.findIndex(s=>s.id===list.contextSessionId)>0; onTriggered:list.reorder(-1) }
        CMenuItem { visible: !list.compact; text:"Move down"; enabled:list.filtered.findIndex(s=>s.id===list.contextSessionId)<list.filtered.length-1; onTriggered:list.reorder(1) }
        CMenuItem { objectName:"sessionContextRename";text:"Rename…";onTriggered:renameSession.openFor(list.contextSession) }
        CMenuSeparator {}
        CMenu {
            id:folderMenu;objectName:"sessionContextFolders";title:list.contextSession.folderId?"Move to folder":"Add to folder"
            Instantiator {
                model:list.folders
                delegate:CMenuItem {
                    required property var modelData
                    objectName:"sessionContextFolder_"+modelData.id;text:modelData.name
                    checkable:true;checked:list.contextSession.folderId===modelData.id
                    onTriggered:list.organize(list.contextSession,{folderId:modelData.id})
                }
                onObjectAdded:(index,object)=>folderMenu.insertItem(index,object)
                onObjectRemoved:(index,object)=>folderMenu.removeItem(object)
            }
            CMenuSeparator { visible:list.folders.length>0 }
            CMenuItem { objectName:"sessionContextNewFolder";text:"New folder…";onTriggered:{list.folderSessionId=list.contextSessionId;folderDialog.createFolder()} }
        }
        CMenuItem { objectName:"sessionContextUnfile";text:"Remove from folder";enabled:!!list.contextSession.folderId;onTriggered:list.organize(list.contextSession,{folderId:null}) }
        CMenuSeparator {}
        CMenuItem { objectName:"sessionContextPin";text:list.contextSession.pinned?"Unpin":"Pin";onTriggered:list.organize(list.contextSession,{pinned:!list.contextSession.pinned}) }
        CMenuItem { objectName:"sessionContextArchive";text:list.contextSession.archived?"Unarchive":"Archive";onTriggered:list.organize(list.contextSession,{archived:!list.contextSession.archived}) }
        CMenuSeparator {}
        CMenuItem { objectName:"sessionContextDelete";text:list.contextSession.temporary?"Discard…":"Delete…";enabled:["starting","working","waiting","stopping"].indexOf(list.contextSession.status)<0;onTriggered:deleteSession.openFor(list.contextSession) }
    }
    CDialog {
        id:deleteSession;objectName:"sessionDeleteDialog"
        property var session:({})
        property string error:""
        property int requestId:-1
        function openFor(value){session=value;error="";open()}
        closePolicy:requestId>=0?Popup.NoAutoClose:Popup.CloseOnEscape|Popup.CloseOnPressOutside
        CText { text:deleteSession.session.temporary?"Discard conversation":"Delete conversation";font.pixelSize:Theme.page;font.weight:Font.DemiBold }
        CText {
            Layout.fillWidth:true;wrapMode:Text.Wrap
            text:"“"+(deleteSession.session.title||"Untitled session")+"” and its transcript, draft, attachments and result cards are removed from PAL. This cannot be undone."
                +(deleteSession.session.temporary?"":" Memory saved from it stays until you forget it in Memory, and the provider’s own history is unchanged.")
        }
        CText { visible:deleteSession.error.length>0;text:deleteSession.error;color:Theme.danger;wrapMode:Text.Wrap;Layout.fillWidth:true }
        RowLayout {
            Layout.fillWidth:true
            CButton { text:"Cancel";Layout.fillWidth:true;enabled:deleteSession.requestId<0;onClicked:deleteSession.close() }
            CButton {
                objectName:"sessionDeleteConfirm";text:deleteSession.requestId>=0?"Deleting…":deleteSession.session.temporary?"Discard":"Delete";danger:true;Layout.fillWidth:true
                enabled:App.connected&&deleteSession.requestId<0
                onClicked:deleteSession.requestId=deleteSession.session.temporary?App.rpc("session.discardTemporary",{id:deleteSession.session.id}):App.rpc("session.delete",{id:deleteSession.session.id,confirmed:true})
            }
        }
        Connections {
            target:App
            function onResult(id,value){
                if(id!==deleteSession.requestId)return;deleteSession.requestId=-1
                if(value?.error){deleteSession.error=String(value.error.message||value.error);return}
                // A deleted conversation never stays selected behind an empty composer.
                if(App.selectedId===deleteSession.session.id){const next=(App.state.sessions||[]).find(s=>s.id!==deleteSession.session.id);App.select(next?next.id:"")}
                deleteSession.close();list.refresh(true)
            }
        }
    }
    CDialog {
        id:renameSession;objectName:"sessionContextRenameDialog"
        property string sessionId:""
        property string error:""
        property int requestId:-1
        function openFor(session){sessionId=session.id;sessionTitle.text=session.title||"";error="";open()}
        function save(){if(requestId<0&&App.connected)requestId=App.rpc("session.rename",{id:sessionId,title:sessionTitle.text.trim()||"Untitled session"})}
        onOpened:{sessionTitle.forceActiveFocus();sessionTitle.selectAll()}
        closePolicy:requestId>=0?Popup.NoAutoClose:Popup.CloseOnEscape|Popup.CloseOnPressOutside
        CText { text:"Rename session";font.pixelSize:Theme.page;font.weight:Font.DemiBold }
        CField { id:sessionTitle;objectName:"sessionContextTitle";Layout.fillWidth:true;maximumLength:100;Accessible.name:"Session title";onAccepted:renameSession.save() }
        CText { visible:renameSession.error.length>0;text:renameSession.error;color:Theme.danger }
        RowLayout {
            Layout.fillWidth:true
            CButton { text:"Cancel";Layout.fillWidth:true;enabled:renameSession.requestId<0;onClicked:renameSession.close() }
            CButton { objectName:"sessionContextSaveTitle";text:renameSession.requestId>=0?"Saving…":"Save title";prominent: true;Layout.fillWidth:true;enabled:App.connected&&renameSession.requestId<0;onClicked:renameSession.save() }
        }
        Connections {
            target:App
            function onResult(id,value){if(id!==renameSession.requestId)return;renameSession.requestId=-1;if(value?.error)renameSession.error=value.error;else{renameSession.close();list.refresh(true)}}
        }
    }
    FolderDialog {
        id:folderDialog
        onSaved:folder=>{
            list.error=""
            if(list.folderSessionId)list.organize(list.sessionById(list.folderSessionId),{folderId:folder.id})
            else list.selectFolder(folder.id)
        }
        onClosed:list.folderSessionId=""
        onDeleted:id=>{if(list.selectedFilter==="folder:"+id)list.setFilter("unfiled");else list.refresh(true)}
    }
    Connections {
        target:App
        function onStateChanged(){if(App.connected&&list.visible&&list.catalogSeen!==(App.state.sessionCatalogRevision||0))catalogRefresh.restart()}
        function onResult(id,value) {
            if(id===list.listRequest){
                const append=list.loadingMore
                list.listRequest=-1;list.loadingMore=false
                if(value?.error){
                    list.retryAppend=append
                    list.catalogError=append ? qsTr("Couldn’t load more sessions.") : qsTr("Couldn’t refresh sessions.")
                    return
                }
                list.catalogError=""
                const rows=list.pendingRows.concat(value?.sessions||value||[])
                if (value?.next && rows.length < list.requestedDepth && list.requestedQuery===JSON.stringify(list.requestParams(null))) {
                    const params=list.requestParams(value.next)
                    params.limit=Math.min(200,list.requestedDepth-rows.length)
                    list.listRequest=App.rpc("sessions.list",params)
                    if (list.listRequest>=0) { list.pendingRows=rows; return }
                }
                list.pendingRows=[]
                list.loadedQuery=list.requestedQuery
                list.remoteSessions=append?list.remoteSessions.concat(rows):rows
                list.remoteLoaded=true;list.catalogSeen=list.catalogRequested;list.nextPage=value?.next||null
                if(list.catalogSeen!==(App.state.sessionCatalogRevision||0))catalogRefresh.restart()
                if(value?.total!==undefined)list.totalSessions=value.total
            }
            if(id===list.historyRequest){list.historyRequest=-1;if(value?.error)list.error=value.error;else {list.history=value;list.historyLoaded=true}}
            if(list.organizeRequests[id]!==undefined){
                const pending=Object.assign({},list.organizeRequests);delete pending[id];list.organizeRequests=pending
                if(value?.error)list.error=value.error;else list.refresh(true)
            }
        }
    }
    onVisibleChanged: {
        if (!visible) return
        if (!remoteLoaded || catalogSeen!==(App.state.sessionCatalogRevision||0)) refresh(true)
        if (savedOffset<0) return
        // Restore relative to the list's current origin after delegate changes.
        const offset=savedOffset
        savedOffset=-1
        Qt.callLater(()=>{
            if (!visible || loadedQuery!==JSON.stringify(requestParams(null))) return
            sessionViewport.forceLayout()
            sessionViewport.contentY=sessionViewport.originY+Math.max(0,Math.min(offset,sessionViewport.contentHeight-sessionViewport.height))
        })
    }
    Component.onCompleted:{rowsReady=true;syncRows();if(visible)refresh(true)}
    NewSession { id:importSession;onSessionOpened:list.sessionActivated() }
}
