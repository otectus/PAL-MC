import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "Labels.js" as Labels
import "TimeText.js" as TimeText
import "UsageLimit.js" as UsageLimit
Item {
    id: chat
    objectName:"chatView"
    signal createRequested()
    signal projectRequested(string cwd)
    property alias panelHost: paneHost
    property alias sidebarHost: sidebarSlot
    property bool showSidebarToggle: false
    signal backRequested()
    signal navigateRequested(string target)
    property bool showBackButton: false
    property bool renaming: false
    RpcClient { id: headerRpc; scope: App.selectedId }
    ProjectInfo { id: projectInfo; directory: App.session.cwd || ""; detect: false }
    function rename() {
        if (headerRpc.busy) return
        headerRpc.call("session.rename",{id:App.selectedId,title:renameTitle.text.trim()||"Untitled session"},result=>{
            if (result.error) App.notify(String(result.error.message||result.error))
            else { renaming=false; focusComposer() }
        })
    }
    function suggestion(prompt) {
        if (!composer.enabled) return
        composer.insert(composer.cursorPosition,(composer.text ? "\n" : "")+prompt)
        focusComposer()
    }
    readonly property var commands: [
        {name:"/context",label:"Review next message",run:()=>contextDrawer.open()},
        {name:"/outline",label:"Jump to a turn",run:()=>outline.open()},
        {name:"/bookmarks",label:"Pinned replies",run:()=>pinnedReplies.openPinned()},
        {name:"/style",label:"Style and posture",run:()=>sessionBehavior.openFor(App.selectedId,"")},
        {name:"/new",label:"New session",run:()=>chat.createRequested()}
    ].concat(App.session.mode==="managed" && !busy ? [{name:"/model",label:"Model and reasoning",run:()=>modelOptions.open()}] : [])
    readonly property var suggestions: composer.activeFocus && /^\/[a-z]*$/.test(composer.text) ? commands.filter(c=>c.name.startsWith(composer.text)) : []
    function runCommand(command) {
        composer.clear()
        command.run()
    }
    CDialog {
        id: outline; accessibleTitle: "Conversation outline"
        CText { text: outline.accessibleTitle; font.family: Theme.heading; font.pixelSize: Theme.title }
        CButton { visible: App.hasOlderMessages; text: "Load earlier turns"; onClicked: App.loadOlderMessages() }
        Repeater {
            model: outline.opened ? App.messages.filter(m=>["user","assistant"].includes(m.role) && App.transcriptRow(m.id)>=0) : []
            CButton {
                required property var modelData
                Layout.fillWidth: true; alignLeft: true; quiet: true
                text: (modelData.role==="user"?"You":App.assistantName)+"  ·  "+String(modelData.text||"").trim().split("\n")[0]
                help: text
                onClicked: {
                    const row = App.transcriptRow(modelData.id)
                    if (row>=0) { chat.takeScrollControl(); scroll.positionViewAtIndex(row,ListView.Beginning) }
                    outline.close()
                }
            }
        }
    }
    readonly property bool compactWidth: width < Theme.wideToolbar
    // Secondary conversation tools stay in one menu beside Send. This leaves the transcript and
    // composer as the stable reading/writing surface at every supported window height.
    // Next-turn choices are keyed by conversation. They are intentionally local unsent state; a
    // choice in one conversation must never overwrite or leak into another conversation.
    property var turnPostures: ({})
    readonly property var turnPosture: turnPostures[App.selectedId] || ({id:"",label:"",session:App.selectedId})
    readonly property bool hasTurnPosture: !!turnPosture.id
    function setTurnPosture(sessionId, value) {
        const next=Object.assign({},turnPostures)
        if(value&&value.id)next[sessionId]=Object.assign({},value,{session:sessionId});else delete next[sessionId]
        turnPostures=next
        if(sessionId===App.selectedId){editorGeneration++;cancelPendingSend("Message options changed before sending. Press Send again.")}
    }
    property var webSourceSelections: ({})
    readonly property var webSources: webSourceSelections[App.selectedId] || ({session:App.selectedId,sites:[],exclude:[],recency:""})
    readonly property bool hasWebSources:webSources.sites.length>0||webSources.exclude.length>0||!!webSources.recency
    function setWebSources(sessionId, value) {
        const next=Object.assign({},webSourceSelections)
        if(value&&(value.sites?.length||value.exclude?.length||value.recency))next[sessionId]=Object.assign({},value,{session:sessionId});else delete next[sessionId]
        webSourceSelections=next
        if(sessionId===App.selectedId){editorGeneration++;cancelPendingSend("Search sources changed before sending. Press Send again.")}
    }
    function webConstraints(){const value={};if(webSources.sites.length)value.sites=webSources.sites;if(webSources.exclude.length)value.exclude=webSources.exclude;if(webSources.recency)value.recency=webSources.recency;return value}
    function sourcesLabel(){
        if(!hasWebSources)return chat.width>=Theme.formBreakpoint?"Sources":"…"
        const parts=[];if(webSources.sites.length)parts.push(webSources.sites.join(", "));if(webSources.exclude.length)parts.push("not "+webSources.exclude.join(", "));if(webSources.recency)parts.push("past "+webSources.recency)
        return parts.join(" · ")
    }
    property var messageFolds: ({})
    property string pendingFocusSession:""
    // @ references: picked with the composer's picker, kept per conversation until sent.
    readonly property var references:WorkbenchState.referencesFor(App.selectedId)
    readonly property var originalFiles:WorkbenchState.originalFilesFor(App.selectedId)
    readonly property var providerTrait:(App.state.providerTraits||{})[App.session.provider||""]||({})
    readonly property bool referencesSupported:providerTrait.tools==="cere"&&!App.session.temporary&&!App.session.remote
    property string pendingReferences:"[]"
    property string pendingOriginalFiles:"[]"
    property string referenceError:""
    property var submissionErrors: ({})
    readonly property string submissionError: submissionErrors[App.selectedId] || ""
    function describeError(error) {
        if(!error)return ""
        if(typeof error==="string")return error
        return String(error.message||error.error?.message||error.code||"The message could not be sent.")
    }
    function setSubmissionError(sessionId,error) {
        if(!sessionId)return
        const next=Object.assign({},submissionErrors),text=describeError(error)
        if(text)next[sessionId]=text;else delete next[sessionId]
        submissionErrors=next
    }
    property int mentionStart:-1
    property string referencePreview:""
    property string referencesSnapshot:"[]"
    property string originalFilesSnapshot:"[]"
    onReferencesChanged:{
        referencePreviewTimer.restart()
        const key=JSON.stringify(references||[])
        if(key===referencesSnapshot)return
        referencesSnapshot=key
        if(!loadingDraft){editorGeneration++;cancelPendingSend("References changed before sending. Press Send again.")}
    }
    onOriginalFilesChanged:{
        const key=JSON.stringify(originalFiles||[])
        if(key===originalFilesSnapshot)return
        originalFilesSnapshot=key
        if(!loadingDraft){editorGeneration++;cancelPendingSend("Original PDFs changed before sending. Press Send again.")}
    }
    Timer { id:referencePreviewTimer;interval:250;onTriggered:{if(!chat.references.length||!App.selectedId){chat.referencePreview="";return}
        referenceRpc.call("references.preview",{sessionId:App.selectedId,references:chat.references,text:composer.text},value=>{if(value.error){chat.referencePreview="";return}
            chat.referencePreview=value.ok?"Adds about "+Math.max(1,Math.round(value.characters/1000))+" thousand characters"+(value.images?" and "+value.images+" image"+(value.images===1?"":"s"):"")+" from "+value.labels.join(", ")+(value.notes.length?". "+value.notes.join("; "):"")+".":"Cannot send these references: "+value.problem}) } }
    property var priorFocusItem:null
    function focusComposer() {
        pendingFocusSession=""
        if (!visible || linked) return
        if (!App.selectedId) { if (welcome.newSession.enabled) welcome.newSession.forceActiveFocus(); return }
        if(composer.enabled){composer.forceActiveFocus();return}
        priorFocusItem=Window.window?.activeFocusItem||null
        pendingFocusSession=App.selectedId
    }
    readonly property string surfaceId: "ui:" + (chat.showBackButton ? "compact" : "workspace")
    readonly property bool surfaceVisible: visible && (!Window.window || Window.window.visible)
    onSurfaceVisibleChanged: {
        if (!surfaceVisible) {
            pendingFocusSession = ""
            cancelPendingSend("")
        } else if (pendingAnchor) Qt.callLater(restoreAnchor)
        else if (follow) Qt.callLater(followLatest)
    }
    onVisibleChanged: {
        if (!visible) pendingFocusSession = ""
    }
    Connections { target: WorkbenchState; function onMessageTargetChanged() { Qt.callLater(chat.consumeMessageTarget) } }
    readonly property var agents: App.session.agents || []
    readonly property var activeAgents: agents.filter(agent => ["starting", "running", "waiting"].indexOf(agent.status) >= 0)
    property var pendingApprovals: []
    readonly property var pendingQuestions: pendingApprovals.filter(approval => approval.kind === "question" || (approval.questions || []).length > 0)
    // A request from a delegated conversation, however deep, belongs to the conversation that started it.
    function descendsFromSelected(sessionId) {
        const parents = {}
        for (const s of App.state.sessions || []) parents[s.id] = s.parentId || ""
        for (let id = sessionId, depth = 0; id && depth < 16; id = parents[id], depth++) if (id === App.selectedId) return true
        return false
    }
    function syncApprovals() {
        const next = (App.state.approvals || []).filter(approval => approval.sessionId === App.selectedId || agents.some(agent => agent.id === approval.sessionId) || descendsFromSelected(approval.sessionId))
        // Preserve focused editors during unrelated provider progress snapshots.
        if (JSON.stringify(next) !== JSON.stringify(pendingApprovals)) pendingApprovals = next
    }
    Component.onCompleted: syncApprovals()
    property bool busy: ["starting","working","waiting","stopping"].indexOf(App.session.status)>=0 || pendingApprovals.some(approval => approval.sessionId === App.selectedId)
    // A task its provider paused at a usage limit (broker/quota.ts): PAL continues it after the reset, without a message.
    readonly property var quotaWait: UsageLimit.wait(App.session)
    property double quotaNow: Date.now()
    readonly property string quotaLine: quotaWait ? UsageLimit.line(App.session, quotaNow, TimeText.twelveHours(App.state.settings?.time?.clockFormat || "system"), Qt.locale().amText, Qt.locale().pmText) : ""
    onQuotaWaitChanged: quotaNow = Date.now()
    // "Tomorrow" becomes "today" at midnight.
    Timer { interval: 60000; repeat: true; running: !!chat.quotaWait; onTriggered: chat.quotaNow = Date.now() }
    // A provider whose follow-ups queue while a turn runs (the broker's provider description says which).
    readonly property bool canSendWhileBusy: ((App.state.providerTraits || {})[App.session.provider]?.queue ?? App.session.provider === "ollama") && App.session.status !== "stopping"
    property bool linked: App.session.mode==="linked"
    property string sessionId: App.selectedId
    property var attachments: []
    property string attachmentBaseline: "[]"
    property var attachmentRequests: ({})
    property string attachmentError: ""
    property var recoverable:({})
    property int recoveryRequest:-1
    property int recoveryRestoreRequest:-1
    property string restoreOwner:""
    property string recoveryOwner:""
    readonly property string recoveryStatus:App.session.status||""
    onRecoveryStatusChanged: if(recoveryStatus==="error"||recoveryStatus==="interrupted")inspectRecovery()
    function inspectRecovery(){if(!App.selectedId||!App.connected)return;recoveryOwner=App.selectedId;recoveryRequest=App.rpc("session.recovery",{id:App.selectedId})}
    property string pendingAttachments: "[]"
    property int editorGeneration: 0
    property var pendingSendIntent: null
    function cancelPendingSend(reason){
        if(!pendingSendIntent)return
        const owner=pendingSendIntent.sessionId
        pendingSendIntent=null
        if(reason&&owner===App.selectedId)setSubmissionError(owner,reason)
    }
    function attachmentIds() { return attachments.map(a=>a.id) }
    readonly property bool importingAttachments:Object.keys(attachmentRequests).some(id=>attachmentRequests[id]===App.selectedId)
    function draftDirty() { return composer.text!==draftBaseline || JSON.stringify(attachmentIds())!==attachmentBaseline }
    onAttachmentsChanged: if(draftSession&&!loadingDraft){editorGeneration++;cancelPendingSend("Attachments changed before sending. Press Send again.");draftTimer.restart()}
    function importAttachment(path) {
        if(!App.session.id||chat.linked||!App.connected)return
        if(App.session.temporary){attachmentError="Temporary conversations accept pasted text only.";return}
        const importing=Object.keys(attachmentRequests).filter(id=>attachmentRequests[id]===App.selectedId).length
        if(attachments.length+importing>=8){attachmentError="Choose up to eight attachments.";return}
        attachmentError=""
        const request=App.rpc("attachments.import",{sessionId:App.selectedId,path:path})
        const next=Object.assign({},attachmentRequests);next[request]=App.selectedId;attachmentRequests=next
    }
    function pasteClipboard() {
        if(!composer.enabled)return
        attachmentError=""
        const content=App.clipboardContent()
        if(content.handled){
            if(content.error){attachmentError=content.error;return}
            for(const path of content.paths||[])importAttachment(path)
        }else{
            // TextEdit preserves cursor placement, selections and undo history.
            composer.paste()
        }
        composer.forceActiveFocus()
    }
    property int proposalRequest:-1
    property int taskProposalRequest:-1
    property bool follow: true
    property string handoff: ""
    property int sendRequest:-1
    property string pendingText:""
    property string pendingSession:""
    property string pendingTurn:""
    property double pendingTime:0
    property string draftSession:""
    property string draftRevision:"0"
    property bool draftHydrated:false
    property string draftBaseline:""
    property bool loadingDraft:false
    property bool draftConflict:false
    // Texts this composer saved or sent. The broker holding one of them after a lost reply is this
    // composer's own work arriving late, not another client's edit.
    property var ownDrafts:[]
    property var unconfirmedSend:null
    function recordOwn(text,attachments){ownDrafts=ownDrafts.filter(d=>d.session!==draftSession||d.text!==text||d.attachments!==attachments).concat([{session:draftSession,text:text,attachments:attachments}]).slice(-8)}
    function ownsBrokerDraft(){const text=App.session.draft||"",attachments=JSON.stringify((App.session.draftAttachments||[]).map(a=>a.id));return ownDrafts.some(d=>d.session===draftSession&&d.text===text&&d.attachments===attachments)}
    // The broker's draft is this composer's: take its revision and keep editing from here.
    function adoptBrokerDraft(){draftRevision=App.session.draftRevision||"0";draftBaseline=App.session.draft||"";attachmentBaseline=JSON.stringify((App.session.draftAttachments||[]).map(a=>a.id));draftConflict=false;unconfirmedSend=null;if(App.connected&&draftDirty())draftTimer.restart()}
    // The text of a send whose outcome is still open is not a draft. Saving it would stop the broker
    // clearing the draft when the turn is accepted, or bring the sent text back after a lost reply.
    readonly property bool sendUnconfirmed:!!unconfirmedSend&&unconfirmedSend.session===draftSession&&composer.text===unconfirmedSend.text
    function holdsOpenSend(){
        const ids=JSON.stringify(attachmentIds())
        return sendRequest>=0&&pendingSession===draftSession&&composer.text===pendingText&&ids===pendingAttachments
            ||sendUnconfirmed&&ids===unconfirmedSend.attachments
    }
    // The outcome of a send whose reply was lost, read from the broker once connected. Sent: its
    // message is queued, or is in a newer turn the provider accepted; the composer then shows the
    // broker's draft. Kept: that turn failed or was refused, or no message arrived within three
    // seconds of reconnecting; the text stays and is saved as the draft. Otherwise it is still open.
    function settleUnconfirmedSend(){
        const sent=unconfirmedSend
        if(!sent||sent.session!==draftSession)return
        if(!App.connected){sent.connectedAt=0;return}
        if(!sent.connectedAt)sent.connectedAt=Date.now()
        // Edited since: the composer holds a new draft, which is saved as usual.
        if(composer.text!==sent.text||JSON.stringify(attachmentIds())!==sent.attachments){unconfirmedSend=null;return}
        const queued="Queued for the next turn:\n\n"+sent.text
        const recorded=App.messages.find(m=>m.role==="user"&&(m.time||0)>=sent.time&&[sent.text,queued].some(t=>m.text===t||String(m.text).startsWith(t+"\n\nAttached")))
        const newer=(App.session.turnId||"")!==sent.turn,status=App.session.status||""
        if(recorded&&(recorded.kind==="queued"||newer&&["working","waiting","idle"].includes(status))){searchThisTurn.checked=false;loadDraft();return}
        if(recorded?newer&&["error","interrupted","disconnected"].includes(status):Date.now()-sent.connectedAt>=3000){unconfirmedSend=null;if(draftDirty())draftTimer.restart()}
    }
    Timer { id:unconfirmedTick;interval:1000;repeat:true;running:!!chat.unconfirmedSend;onTriggered:chat.settleUnconfirmedSend() }
    property var draftRequests:({})
    property bool saveQueued:false
    // Composer and reading position carried between the compact panel and the workspace.
    property string viewBaseline:""
    property string remoteView:""
    property bool viewPristine:true
    property int restoreSerial: 0
    property bool restoringView:false
    property bool restoringEditor:false
    property var trackedEditor:({cursor:0,selectionStart:0,selectionEnd:0})
    property var editorRestore:null
    property var pendingAnchor:null
    property var settlingAnchor:null
    property var trackedAnchor:({anchorId:"",anchorOffset:0,atEnd:true})
    property string messageTargetKey:""
    property int messageTargetPages:0
    property bool messageTargetWaiting:false
    function consumeMessageTarget() {
        const target = WorkbenchState.messageTarget
        if (!target || target.sessionId !== sessionId || target.sessionId !== App.selectedId) return
        const key = target.sessionId + ":" + target.messageId
        if (key !== messageTargetKey) { messageTargetKey = key; messageTargetPages = 0; messageTargetWaiting = false }
        if (App.transcriptRow(target.messageId) >= 0) {
            cancelAnchorRestore()
            pendingAnchor = { id: String(target.messageId), offset: 0 }
            follow = false
            WorkbenchState.messageTarget = null
            Qt.callLater(restoreAnchor)
            return
        }
        // Request only bounded history while this exact conversation remains selected.
        if (!App.hasOlderMessages || messageTargetPages >= 8) { WorkbenchState.messageTarget = null; return }
        if (!messageTargetWaiting) { messageTargetPages++; messageTargetWaiting = true; App.loadOlderMessages() }
    }
    // Announce meaningful turn transitions once. Streaming text stays available to read at the user's pace.
    readonly property string spokenStatus: {
        if (!sessionId) return ""
        if (busy || !App.connected || App.brokerUnresponsive) return activityStatus()
        if (quotaWait) return quotaLine
        switch (App.session.status) {
        case "error": return qsTr("The turn failed. Details are in the conversation.")
        case "interrupted": return qsTr("The turn was interrupted.")
        case "disconnected": return qsTr("The provider disconnected.")
        default: return qsTr("Ready")
        }
    }
    property string spokenSession: ""
    onSpokenStatusChanged: {
        const sameSession = spokenSession === sessionId
        spokenSession = sessionId
        if (sameSession && spokenStatus && visible && Window.window?.active)
            Accessible.announce(spokenStatus)
    }
    function activityStatus() {
        // The last known turn may have ended while the broker was away; never show it as live.
        if (App.brokerUnresponsive) return "PAL is not responding — waiting for it…"
        if (!App.connected) return "Connection lost — reconnecting…"
        if (App.session.status === "stopping") return "Stopping…"
        if (pendingQuestions.length) return pendingQuestions.length === 1 ? "Waiting for your answer…" : "Waiting for your answers…"
        if (pendingApprovals.length) return "Waiting for permission…"
        if (activeAgents.length) {
            const waiting = activeAgents.filter(agent => agent.status === "waiting").length
            return activeAgents.length + (activeAgents.length === 1 ? " subagent active" : " subagents active") + (waiting ? " · " + waiting + " waiting…" : "…")
        }
        switch (App.session.activity) {
        case "recalling": return "Recalling memory…"
        case "thinking": return "Thinking…"
        case "speaking": return "Writing a response…"
        case "working": return "Using tools…"
        case "delegating": return "Delegating work…"
        case "waitingForAgents": return "Waiting for subagents…"
        case "compacting": return "Compacting context…"
        case "planning": return "Planning…"
        // "Your input" only with a request on screen (handled above); otherwise say what is known.
        default: return App.session.status === "waiting" ? "Waiting for a decision…" : "Working on it…"
        }
    }
    function loadDraft(editor) {
        const session = App.session
        const saved = draftSession && session.id === draftSession && session.draftIncluded !== false ? session : null
        draftHydrated = !!editor || !!saved
        loadingDraft = true
        draftRevision = editor?.revision ?? saved?.draftRevision ?? "0"
        draftBaseline = editor?.baseline ?? saved?.draft ?? ""
        const text = editor ? editor.text : draftBaseline
        if (composer.text !== text) composer.text = text
        attachments = editor?.attachments ?? saved?.draftAttachments ?? []
        attachmentBaseline = editor ? editor.attachmentBaseline : JSON.stringify(attachmentIds())
        draftConflict = false
        unconfirmedSend = null
        loadingDraft = false
        trackedEditor={cursor:composer.cursorPosition,selectionStart:composer.selectionStart,selectionEnd:composer.selectionEnd}
        draftTimer.stop()
        recoverable = {}
        if (draftHydrated) { inspectRecovery(); restoreOfflineDraft() }
    }
    // Text typed in this conversation while the broker was away comes back to its composer.
    function restoreOfflineDraft(){
        const offline=App.takeOfflineDraft(draftSession)
        if(offline.text===undefined)return
        loadingDraft=true;composer.text=offline.text;attachments=offline.attachments||[];loadingDraft=false
        // Changed elsewhere meanwhile: keep this text and let the reader choose Keep mine or Reload.
        if(offline.expectedRevision!==draftRevision){draftConflict=true;draftTimer.stop()}
        else if(App.connected)draftTimer.restart()
    }
    // flush: the surface is hiding or closing, so a save waiting on another hands over to the controller.
    // previous: the selection already moved on, so the reading position comes from the tracked anchor.
    function saveDraft(flush,previous){
        if(!draftHydrated)return
        if(!draftSession||draftConflict||importingAttachments||holdsOpenSend())return
        if(!App.connected){
            // Held by this window's process until the broker returns or this conversation opens again.
            if(draftDirty())App.keepOfflineDraft(draftSession,{text:composer.text,attachmentIds:attachmentIds(),attachments:attachments,expectedRevision:draftRevision,scroll:previous?0:scroll.contentY,view:viewState(previous)})
            return
        }
        const view=viewState(previous),key=viewKey(view),textDirty=draftDirty()
        const ids=attachmentIds(),params={id:draftSession,text:composer.text,attachmentIds:ids,scroll:previous?0:scroll.contentY,view:view}
        const inflight=Object.keys(draftRequests).find(id=>draftRequests[id].session===draftSession)
        if(inflight!==undefined){
            const prior=draftRequests[inflight]
            if(!prior.deferred&&prior.text===params.text&&prior.attachments===JSON.stringify(ids)&&prior.view===key)return
            if(flush){App.deferDraft(Number(inflight),Object.assign({},params,{attachments:attachments,expectedRevision:draftRevision}));prior.deferred=true;saveQueued=false}
            else saveQueued=true
            return
        }
        if(!textDirty&&key===viewBaseline)return
        params.expectedRevision=draftRevision
        const id=App.rpc("session.draft",params);if(id<0)return
        recordOwn(composer.text,JSON.stringify(ids))
        const pending=Object.assign({},draftRequests);pending[id]={session:draftSession,text:composer.text,attachments:JSON.stringify(ids),view:key,viewOnly:!textDirty};draftRequests=pending
    }
    function viewKey(v){v=v||({});return [Math.trunc(v.cursor||0),Math.trunc(v.selectionStart||0),Math.trunc(v.selectionEnd||0),v.webSearch===true,v.activityExpanded===true,v.anchorId||"",Math.round(v.anchorOffset||0),v.atEnd!==false,v.focus||""].join("|")}
    function liveEditorView(){return {cursor:composer.cursorPosition,selectionStart:composer.selectionStart,selectionEnd:composer.selectionEnd}}
    function trackEditorView(){
        if(loadingDraft||restoringView||restoringEditor)return
        const editor=liveEditorView()
        // A programmatic or pointer selection can arrive just before the platform reports focus.
        // Keep that real range, but ignore the empty range Wayland emits while deactivating a surface.
        if(!composer.activeFocus&&editor.selectionStart===editor.selectionEnd)return
        trackedEditor=editor
    }
    function scheduleEditorRestore(view,owner,serial){
        const clean=n=>Math.max(0,Math.trunc(Number(n)||0))
        // The saved view can arrive in the session summary before its draft text is hydrated.
        // Retain the raw positions until that text exists instead of clamping them to an empty editor.
        trackedEditor={cursor:clean(view.cursor),selectionStart:clean(view.selectionStart),selectionEnd:clean(view.selectionEnd)}
        editorRestore={owner:owner,serial:serial,cursor:trackedEditor.cursor,selectionStart:trackedEditor.selectionStart,selectionEnd:trackedEditor.selectionEnd,passes:250,stable:0}
        restoringEditor=true
        editorRestoreTimer.interval=0
        editorRestoreTimer.restart()
    }
    function applyEditorRestore(){
        const pending=editorRestore
        if(!pending||pending.owner!==App.selectedId||pending.serial!==restoreSerial){editorRestore=null;restoringEditor=false;return}
        const target=Math.max(pending.cursor,pending.selectionStart,pending.selectionEnd)
        if(!draftHydrated&&composer.length<target){
            if(--pending.passes<=0){editorRestore=null;restoringEditor=false;return}
            editorRestoreTimer.interval=20
            editorRestoreTimer.restart()
            return
        }
        const length=composer.length,clamp=n=>Math.max(0,Math.min(length,Math.trunc(Number(n)||0)))
        const start=clamp(pending.selectionStart),end=clamp(pending.selectionEnd),cursor=clamp(pending.cursor)
        if(end>start){
            if(cursor===start)composer.select(end,start)
            else composer.select(start,end)
        }else composer.cursorPosition=cursor
        const matches=composer.cursorPosition===cursor&&composer.selectionStart===start&&composer.selectionEnd===end
        pending.stable=matches?pending.stable+1:0
        pending.passes--
        if(pending.stable>=3||pending.passes<=0){trackedEditor={cursor:cursor,selectionStart:start,selectionEnd:end};editorRestore=null;restoringEditor=false;return}
        editorRestoreTimer.interval=20
        editorRestoreTimer.restart()
    }
    // The message at the top of the conversation and how far into it the reader is.
    function computeAnchor(){
        // A hidden page (Sessions, Settings…) keeps the last position the reader saw.
        if(!chat.visible||!chat.Window.window?.visible||!scroll.visible||chat.pendingAnchor||chat.settlingAnchor)return null
        // Preserve the saved fraction across window switches. Sampling a delegate as it
        // reflows at each new width can gradually move the anchor into an adjacent message.
        if(viewPristine && !follow && trackedAnchor.anchorId)return null
        if(!App.session.id||scroll.count===0||chat.follow||scroll.atYEnd)return {anchorId:"",anchorOffset:0,atEnd:true}
        for(const probe of [1,scroll.spacing+2]){
            const index=scroll.indexAt(scroll.width/2,scroll.contentY+probe)
            const card=index<0?null:scroll.itemAtIndex(index)
            // The offset is a share of the message's height (in ten-thousandths), so it survives reflow.
            if(card&&card.message&&card.message.id)return {anchorId:String(card.message.id),anchorOffset:Math.round(10000*Math.max(0,scroll.contentY-card.y)/Math.max(1,card.height)),atEnd:false}
        }
        return null
    }
    function viewState(previous){
        const anchor=previous?trackedAnchor:(computeAnchor()||trackedAnchor)
        const editor=!previous&&composer.activeFocus?liveEditorView():trackedEditor
        return {cursor:editor.cursor,selectionStart:editor.selectionStart,selectionEnd:editor.selectionEnd,webSearch:searchThisTurn.checked,activityExpanded:activityPanel.expanded,
            anchorId:anchor.anchorId,anchorOffset:anchor.anchorOffset,atEnd:anchor.atEnd,focus:composer.activeFocus?"composer":""}
    }
    function restoreView(view){
        editorRestoreTimer.stop();editorRestore=null;restoringEditor=false
        cancelAnchorRestore()
        restoringView=true
        const owner=sessionId
        const serial=++restoreSerial
        const v=view||({})
        if(view){
            searchThisTurn.checked=v.webSearch===true
            activityPanel.expanded=v.activityExpanded===true
        }else{
            searchThisTurn.checked=false
            activityPanel.expanded=false
        }
        pendingAnchor=view&&v.atEnd===false&&v.anchorId?{id:String(v.anchorId),offset:Number(v.anchorOffset)||0}:null
        const restoreReadingPosition = !!pendingAnchor
        if (restoreReadingPosition) anchorTimeout.start()
        if (view) trackedAnchor = restoreReadingPosition
            ? {anchorId:pendingAnchor.id, anchorOffset:pendingAnchor.offset, atEnd:false}
            : {anchorId:"", anchorOffset:0, atEnd:true}
        follow=!restoreReadingPosition
        Qt.callLater(() => {
            if (owner !== App.selectedId || serial !== restoreSerial) return
            if (restoreReadingPosition) restoreAnchor()
            else if (!view && viewPristine && App.session.scroll > 0) scroll.contentY = App.session.scroll
            else followLatest()
            if (view && v.focus === "composer") focusComposer()
            // Focus and the platform text input settle after the editor's text is applied. Restore
            // the range after that handoff, and briefly verify it against late Wayland focus updates.
            if(view)Qt.callLater(()=>{if(owner===App.selectedId&&serial===restoreSerial)scheduleEditorRestore(v,owner,serial)})
        })
        remoteView=viewKey(view);viewBaseline=view?remoteView:"";viewPristine=true
        restoringView=false
    }
    function cancelAnchorRestore() {
        anchorTimeout.stop()
        anchorSettle.stop()
        pendingAnchor = null
        settlingAnchor = null
    }
    function takeScrollControl() {
        cancelAnchorRestore()
        viewPristine = false
        follow = false
    }
    function finishScroll() {
        if (scroll.atYEnd) follow = true
        trackedAnchor = computeAnchor() || trackedAnchor
    }
    function jumpToLatest() {
        cancelAnchorRestore()
        viewPristine = false
        scroll.cancelFlick()
        follow = true
        trackedAnchor = {anchorId:"", anchorOffset:0, atEnd:true}
        scroll.positionViewAtEnd()
    }
    // Restores by message, not pixels: the same message stays on top when widths reflow.
    function restoreAnchor(){
        if(!pendingAnchor||!App.session.id)return
        const row=App.transcriptRow(pendingAnchor.id)
        if(row<0 || row>=scroll.count || scroll.height<=0)return
        anchorTimeout.stop()
        restoringView=true
        scroll.positionViewAtIndex(row,ListView.Beginning)
        placeAnchor(row,pendingAnchor.offset)
        // Cards finish formatting a moment later; keep the anchor in place until they settle.
        settlingAnchor={id:pendingAnchor.id,offset:pendingAnchor.offset,passes:6};anchorSettle.restart()
        pendingAnchor=null;follow=false
        restoringView=false
    }
    function placeAnchor(row,offset){
        const card=scroll.itemAtIndex(row)
        if(!card){scroll.positionViewAtIndex(row,ListView.Beginning);return}
        // Rounding after reflow must not slip the anchored message past the top edge.
        const target=card.y+Math.min(Math.max(0,card.height-2),Math.round(card.height*Math.max(0,Math.min(9999,offset))/10000))
        scroll.contentY=Math.max(scroll.originY,Math.min(scroll.originY+scroll.contentHeight-scroll.height,target))
    }
    onSessionIdChanged: {
        renaming=false
        composerCard.expandedEditor=false
        pendingSendIntent=null
        referencesSnapshot=JSON.stringify(references||[])
        originalFilesSnapshot=JSON.stringify(originalFiles||[])
        if(pendingFocusSession!==sessionId)pendingFocusSession=""
        submissionRecovery.close()
        referenceError="";referencePreview=""
        if (draftSession) {
            draftTimer.stop()
            saveDraft(true, true)
            const outgoing = Object.values(draftRequests).find(request => request.session === draftSession)
            // A quick round trip can return before the broker acknowledges this edit.
            if (outgoing && draftHydrated) {
                outgoing.editor = {text:composer.text, attachments:attachments, revision:draftRevision,
                    baseline:draftBaseline, attachmentBaseline:attachmentBaseline, view:viewState(true)}
            }
        }
        draftSession = sessionId
        const incoming = Object.values(draftRequests).find(request => request.session === draftSession)
        loadDraft(incoming?.editor)
        attachmentError="";saveQueued=false
        activityPanel.expanded=false;trackedAnchor={anchorId:"",anchorOffset:0,atEnd:true}
        restoreView(incoming?.editor?.view || App.session.view)
        Qt.callLater(consumeMessageTarget)
    }
    Component.onDestruction: { pendingSendIntent=null;saveDraft(true) }
    // Below its minimum height the page scrolls, so every control stays reachable.
    Flickable {
        id:chatPage;objectName:"chatPage"
        anchors.fill:parent;clip:true
        contentWidth:width;contentHeight:Math.max(height,column.implicitHeight)
        interactive:contentHeight>height+1;boundsBehavior:Flickable.StopAtBounds
        ScrollBar.vertical:CScrollBar { policy:chatPage.interactive?ScrollBar.AlwaysOn:ScrollBar.AlwaysOff }
        Rectangle {
            visible: Theme.original
            width: chatPage.width; height: Theme.header
            color: Theme.strip
        }
        CFrame {
            visible: Theme.original && metadata.visible
            x: column.x - Theme.space2; y: metadata.y - Theme.space1
            width: column.width+Theme.space4; height: metadata.height+Theme.space2
        }
    ColumnLayout {
        id:column
        readonly property int inset: Theme.original ? Theme.space3 : chat.compactWidth ? Theme.space2 : Theme.space5
        width: Math.max(0, Math.min(Theme.readingWidth,chatPage.width-2*inset-(chatPage.interactive?Theme.minimumTarget:0)))
        x: Math.round((chatPage.width-width)/2)
        height: chatPage.contentHeight
        spacing: Theme.space2
        RowLayout {
            Layout.fillWidth:true;spacing:Theme.space2
            Layout.preferredHeight: Theme.header
            // Keep the pane controls at the edges even with a narrow reading column.
            Layout.leftMargin: chat.showBackButton ? 0 : Theme.space3 - column.x
            Layout.rightMargin: Layout.leftMargin
            Item {
                id: sidebarSlot; visible: chat.showSidebarToggle
                Layout.preferredWidth: Theme.panelTarget; Layout.preferredHeight: Theme.panelTarget
            }
            CButton { objectName:"backToSessions";visible:chat.showBackButton;text:"";iconName:"back";help:"Back to sessions";Accessible.name:"Back to sessions";onClicked:chat.backRequested() }
            Text {
                id:sessionTitle; objectName:"sessionTitle"; visible: !chat.renaming
                text:App.session.title||"Chat"; Accessible.role:Accessible.Heading
                Layout.fillWidth:true; Layout.minimumWidth:0; color:Theme.original ? Theme.white : Theme.text; font.family:Theme.heading
                font.pixelSize:Theme.page; elide:Text.ElideRight; textFormat:Text.PlainText
                HoverHandler { id:titleHover }
                CTip { visible: titleHover.hovered && sessionTitle.truncated; text: sessionTitle.text }
            }
            CField {
                id:renameTitle; objectName:"renameSessionTitle"; visible:chat.renaming; Layout.fillWidth:true
                maximumLength:100; Accessible.name:"Session title"; onAccepted:chat.rename()
                Keys.onEscapePressed: { chat.renaming=false; chat.focusComposer() }
            }
            CButton {
                objectName:chat.renaming?"saveSessionTitle":"renameSession"; quiet:!Theme.original; visible:!!App.session.id
                iconName:chat.renaming?"check":"edit"; help:chat.renaming?"Save title":"Rename session"
                implicitWidth:Theme.compactHeight; enabled: App.connected && !headerRpc.busy
                onClicked: {
                    if (chat.renaming) chat.rename()
                    else {chat.renaming=true;renameTitle.text=App.session.title||"";renameTitle.forceActiveFocus();renameTitle.selectAll()}
                }
            }
            CButton {
                objectName:"pinSession"; visible:!!App.session.id && !App.session.temporary
                quiet:!Theme.original; primary:!!App.session.pinned; iconName:"star"; implicitWidth:Theme.compactHeight
                help:primary?"Unpin session":"Pin session"; enabled:App.connected && !headerRpc.busy
                onClicked:headerRpc.call("session.organize",{id:App.selectedId,pinned:!primary,expectedRevision:App.session.revision},r=>{if(r.error)App.notify(String(r.error.message||r.error))})
            }
            CButton {
                quiet:!Theme.original; iconName:"sessions"; implicitWidth:Theme.compactHeight
                visible:!!App.session.id && scroll.count>0; help:"Conversation outline"
                onClicked:outline.open()
            }
            Item {
                id:paneHost; visible: !!App.session.id
                Layout.preferredWidth:Theme.panelTarget;Layout.preferredHeight:Theme.panelTarget
            }
        }
        ColumnLayout {
            id: metadata
            visible: !!App.session.id
            Layout.fillWidth: true
            RowLayout {
                Layout.fillWidth: true; spacing: Theme.space2
                Text {
                    id:sessionSubtitle; objectName:"sessionSubtitle"
                    text:App.session.provider?Labels.provider(App.session.provider)+" · "+(App.session.model||"Provider default"):""
                    Layout.maximumWidth: column.width*.4; color:Theme.muted; font.family:Theme.font; font.pixelSize:Theme.secondary
                    elide:Text.ElideMiddle; textFormat:Text.PlainText
                    HoverHandler { id:subtitleHover }
                    CTip { visible: subtitleHover.hovered && sessionSubtitle.truncated; text: sessionSubtitle.text }
                }
                CButton {
                    visible:!!text; text:App.session.cwd||""; help:text+" · Browse workspace files"
                    Layout.fillWidth:true; Layout.minimumWidth:0; implicitHeight:Theme.statusHeight
                    alignLeft:true; quiet:true; iconName:"projects"; iconExtent:Theme.iconSmall; font.pixelSize:Theme.secondary
                    onClicked: WorkbenchState.show("files")
                }
                CText { visible: !!text && chat.width>Theme.formBreakpoint; text:projectInfo.branch; color:Theme.muted; font.pixelSize:Theme.caption; Layout.maximumWidth:Theme.fieldWidth; elide:Text.ElideRight; wrapMode:Text.NoWrap }
                CButton { quiet:true; implicitHeight:Theme.statusHeight; font.pixelSize:Theme.secondary; iconName:"context"; iconExtent:Theme.iconSmall; text:chat.width>Theme.formBreakpoint?"Context":""; help:"Review context"; onClicked:contextDrawer.open() }
            }
            // A05: the project task this conversation works on, set and released only by the person.
            RowLayout {
                objectName:"sessionTask";visible:!!App.session.task;Layout.fillWidth:true;spacing:Theme.space1
                CIcon { name:"check";implicitWidth:Theme.iconSmall;implicitHeight:Theme.iconSmall;color:Theme.accentText }
                CText { objectName:"sessionTaskText";Layout.fillWidth:true;text:"Working on: "+(App.session.task?.text||"");color:Theme.accentText;font.pixelSize:Theme.caption;elide:Text.ElideRight;wrapMode:Text.NoWrap }
                CButton { objectName:"sessionTaskStop";text:"Leave task";quiet:true;implicitHeight:Theme.minimumTarget+Theme.space1;leftPadding:Theme.space2;rightPadding:Theme.space2;help:"Stop working on this task here";Accessible.name:help;onClicked:App.rpc("capsules.workOn",{sessionId:App.session.id,taskId:null}) }
            }
        }
    RowLayout {
        visible:App.session.temporary===true;Layout.fillWidth:true
        CText { Layout.fillWidth:true;text:"Temporary · no PAL history or memory. External providers may retain this conversation.";color:Theme.amber;font.pixelSize:Theme.caption }
        CButton { text:"Discard";danger:true;onClicked:App.rpc("session.discardTemporary",{id:App.selectedId}) }
    }
    Rectangle {
        objectName:"sessionError";visible: !!App.session.error; Layout.fillWidth: true; implicitHeight: errorText.implicitHeight+2*Theme.space2; radius: Theme.radiusControl; color: Theme.dangerSurface; border.color: Theme.dangerBorder
        RowLayout {
            id:errorText; x:Theme.space3; y:Theme.space2; width:parent.width - 2*x
            CText { text:App.session.error || ""; color:Theme.danger; maximumLineCount:3; elide:Text.ElideRight; font.pixelSize:Theme.secondary; Accessible.role:Accessible.AlertMessage }
            CButton { text:"Details"; quiet:true; implicitHeight:Theme.compactHeight; onClicked:providerProblem.open() }
        }
    }
    // Waiting for a usage limit is not waiting for a person: no request is open, and nothing needs an answer.
    Rectangle {
        objectName:"quotaWait";visible:!!chat.quotaWait;Layout.fillWidth:true;implicitHeight:quotaRow.implicitHeight+2*Theme.space2
        radius:Theme.radiusControl;color:Theme.surface;border.color:Theme.activeBorder
        RowLayout {
            id:quotaRow; x:Theme.space3; y:Theme.space2; width:parent.width - 2*x; spacing:Theme.space2
            CText { objectName:"quotaWaitText";text:chat.quotaLine;color:Theme.accentText;font.pixelSize:Theme.secondary }
            CButton { objectName:"cancelAutoResume";visible:chat.quotaWait?.state!=="checking";text:"Cancel auto-resume";quiet:true;implicitHeight:Theme.compactHeight
                help:"Keep this conversation paused. Send a message to continue it yourself."
                onClicked:App.rpc("session.cancelResume",{id:App.selectedId}) }
        }
    }
    RowLayout {
        visible:!!App.session.remote;Layout.fillWidth:true
        CText { Layout.fillWidth:true;text:"Mobile restrictions remain active for this session, including desktop turns.";color:Theme.amber;font.pixelSize:Theme.secondary }
        CButton { text:"Detach mobile";enabled:!chat.busy;onClicked:App.rpc("session.detachRemote",{id:App.selectedId}) }
    }
    RowLayout {
        objectName:"draftConflict";visible:chat.draftConflict;Layout.fillWidth:true
        CText { Layout.fillWidth:true;text:"Draft changed on another client. Your text is retained.";color:Theme.amber;font.pixelSize:Theme.secondary }
        CButton { text:"Copy mine";onClicked:App.copy(composer.text) }
        CButton { objectName:"draftReload";text:"Reload";onClicked:chat.loadDraft() }
        CButton { objectName:"draftKeepMine";text:"Keep mine";onClicked:{chat.draftRevision=App.session.draftRevision||"0";chat.draftBaseline=App.session.draft||"";chat.draftConflict=false;chat.saveDraft()} }
    }
    Item {
        id:conversationArea;objectName:"conversationArea";Layout.fillWidth:true;Layout.fillHeight:true;Layout.minimumHeight:Theme.minimumTarget;clip:true
        // The page scrolls rather than squeezing the conversation (and any pending question) to a sliver.
        implicitHeight: chat.pendingQuestions.length ? Theme.editorLarge : !App.session.id ? Theme.editorMedium : Math.min(Theme.editorMedium, Math.max(Theme.rowDetailHeight, chat.height - Theme.editorLarge))
        Welcome {
            id: welcome
            visible: !App.session.id
            anchors.fill: parent
            onCreateRequested: chat.createRequested()
            onProvidersRequested: chat.navigateRequested("connections")
            onProjectRequested: cwd=>chat.projectRequested(cwd)
        }
        Rectangle { anchors.fill: parent; visible: !!App.session.id && !Theme.original; color: Theme.transcript }
        ListView {
            id: scroll; objectName:"messageList"; visible: !!App.session.id; anchors.fill: parent; anchors.margins: Theme.space2; clip: true
            spacing:Theme.messageGap;cacheBuffer:300;reuseItems:true
            boundsBehavior:Flickable.StopAtBounds
            // Dragging the scrollbar is reading too: it must stop new output from pulling the view down.
            ScrollBar.vertical: CScrollBar {
                onPressedChanged: {
                    if (pressed) chat.takeScrollControl()
                    else chat.finishScroll()
                }
            }
            model: App.transcript
            delegate: Item {
                id: transcriptRow
                required property int index
                required property var entry
                readonly property var message: entry
                readonly property bool authoredByUser: entry.role === "user" && entry.kind !== "delegation" && entry.kind !== "continuation"
                width: Math.max(0, scroll.width - Theme.minimumTarget)
                height: messageCard.implicitHeight

                MessageCard {
                    id: messageCard
                    message: transcriptRow.entry
                    foldOwner: chat
                    verticalViewport: scroll
                    width: transcriptRow.width
                    height: implicitHeight

                    canExport: true
                    onProposalRequested: kind => {
                        chat.proposalRequest = App.rpc("memoryReview.propose", {sessionId:message.sessionId, messageId:message.id, kind:kind})
                    }
                    onTaskProposed: text => {
                        const params = {sessionId:message.sessionId, messageId:message.id}
                        if (text.trim()) params.text = text.trim().slice(0, 2000)
                        chat.taskProposalRequest = App.rpc("capsules.proposeTask", params)
                    }
                    onBranchRequested: text => { branch.contextText = text; branch.open() }
                    onExportRequested: exportDialog.openFor(message.sessionId, [message.id])
                    onQuoteRequested: text => {
                        composer.text += (composer.text ? "\n\n" : "") + text.split("\n").map(line => "> " + line).join("\n") + "\n\n"
                        chat.focusComposer()
                    }
                }
            }
            footer:Column {
                onHeightChanged: if (chat.follow && chat.pendingQuestions.length) Qt.callLater(chat.revealQuestion)
                width:scroll.width-Theme.minimumTarget;spacing:Theme.space2
                Text { visible: (App.session.queuedCount||0)>0; width:parent.width; text: App.session.queuedCount+(App.session.queuedCount===1?" message queued":" messages queued")+" · sends after this turn"; color:Theme.cyan;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap }
                Text { objectName:"pendingUpdates"; readonly property int waiting:App.session.pendingUpdates||0; visible:waiting>0;width:parent.width;text:waiting+(waiting===1?" delegated result is waiting":" delegated results are waiting")+(chat.busy?" · reported when this turn ends":" · reported after your next message");color:Theme.cyan;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap }
                Repeater {
                    model: chat.pendingQuestions
                    ApprovalCard {
                        required property var modelData
                        width: parent.width
                        approval: modelData
                    }
                }
                Image {
                    visible: scroll.count===0 && !!App.session.id && !chat.busy && scroll.height>Theme.editorMedium
                    width: Theme.thumbCompact; height: width; source: Theme.art+"pal-robot.png"
                    anchors.horizontalCenter: parent.horizontalCenter; fillMode: Image.PreserveAspectFit; mipmap: true
                }
                Text { visible: scroll.count===0 && !!App.session.id && !chat.busy; text: chat.linked ? "Linked terminal · lifecycle observation only. Continue this conversation in its terminal. Once it ends, use CLI history to hand it to PAL." : App.session.nativeId ? "This session will continue its CLI context when you send a message." : "Your session is ready. Tell me what you have in mind."; width: parent.width; wrapMode: Text.Wrap; color: Theme.hint; font.family: Theme.font; font.pixelSize: Theme.body;horizontalAlignment:Text.AlignHCenter }
                Flow {
                    width: parent.width; spacing: Theme.space2
                    visible: scroll.count===0 && composer.enabled && !chat.busy
                    Repeater {
                        model: ["Explain this project", "Review recent changes", "Help debug a build"]
                        CButton {
                            required property string modelData
                            text: modelData; implicitHeight: Theme.compactHeight
                            onClicked: chat.suggestion(modelData)
                        }
                    }
                }
            }
            onMovementStarted: chat.takeScrollControl()
            // Markdown formatting, image loading and composer resizing can change the bottom
            // after the last message notification. Coalesce until the new layout is available.
            onContentHeightChanged: if (chat.follow) Qt.callLater(chat.followLatest)
            onAtYEndChanged: if (!atYEnd && chat.follow) Qt.callLater(chat.followLatest)
            onHeightChanged: {
                if (chat.pendingAnchor) Qt.callLater(chat.restoreAnchor)
                else if (chat.follow) Qt.callLater(chat.followLatest)
            }
            onCountChanged: if (chat.pendingAnchor) Qt.callLater(chat.restoreAnchor)
            onContentYChanged:if(!chat.restoringView&&!chat.pendingAnchor)anchorTracker.restart()
            // Long histories load in bounded pages; reaching the top requests the previous one.
            onAtYBeginningChanged:if(atYBeginning&&App.hasOlderMessages)App.loadOlderMessages()
            onMovementEnded: chat.finishScroll()
        }
        CButton { objectName:"latestMessages"; visible: !chat.follow && !!App.session.id; anchors.bottom: parent.bottom; anchors.horizontalCenter: parent.horizontalCenter; text: qsTr("Latest messages"); iconName:"down"; prominent: true; onClicked: chat.jumpToLatest() }
    }
    ActivityPanel {
        id:activityPanel;objectName:"activityPanel";visible:!!App.session.id&&(chat.busy||App.activityCount>0||chat.agents.length>0||App.hasOlderMessages||pendingInput.length>0);Layout.fillWidth:true
        onExpandedChanged:if(!chat.restoringView)chat.viewPristine=false
        onRetryRequested:title=>{
            chat.suggestion("Review the failed step “"+title+"” and retry it if appropriate.")
            expanded=false
        }
        Layout.preferredHeight:implicitHeight
        // On short windows the page can scroll. Leave at least one event visible
        // even with search open, and keep the collapse control in the viewport.
        readonly property real heightLimit: Math.max(minimumTimelineHeight, Math.min(chat.height * .5, chat.height - Theme.editorLarge))
        maximumHeight: Math.min(heightLimit, Math.max(minimumTimelineHeight,
            WorkbenchState.layout.activityHeight || (chat.compactWidth ? Theme.activityCompact : Theme.menuMaxHeight)))
        onHeightChanged: if (expanded && visible) Qt.callLater(revealTimeline)
        function revealTimeline() {
            if (!expanded || !visible || !chatPage.interactive) return
            const top = mapToItem(chatPage.contentItem, 0, 0).y
            const target = Math.min(top, Math.max(chatPage.contentY, top + height - chatPage.height))
            chatPage.contentY = Math.max(0, Math.min(target, chatPage.contentHeight - chatPage.height))
        }
    }
    PaneGrip {
        objectName: "activityResize"; visible: activityPanel.visible && activityPanel.expanded && maximum > minimum
        Layout.fillWidth: true; Layout.preferredHeight: Theme.minimumTarget
        coordinateSpace: chat; label: qsTr("Resize activity"); vertical: true
        extent: activityPanel.maximumHeight; minimum: activityPanel.minimumTimelineHeight; maximum: activityPanel.heightLimit
        onResized: size => WorkbenchState.layout.activityHeight = size
        onResetRequested: WorkbenchState.layout.activityHeight = 0
    }
    CText { visible:!!chat.attachmentError;text:chat.attachmentError;color:Theme.danger;Layout.fillWidth:true;font.pixelSize:Theme.secondary }
    Flickable {
        id:attachmentScroll;objectName:"attachmentStrip"
        // Wide windows wrap chips onto a second row; narrow ones scroll sideways with a visible bar.
        readonly property bool wraps:chat.width>=Theme.fullToolbar
        visible:chat.attachments.length>0;Layout.fillWidth:true
        Layout.preferredHeight:Math.min(attachmentRow.height,wraps?2*(Theme.attachmentThumbnail+Theme.space4):Theme.attachmentThumbnail+Theme.space3)+(contentWidth>width?Theme.minimumTarget:0)
        contentWidth:attachmentRow.width;contentHeight:attachmentRow.height;clip:true
        flickableDirection:wraps?Flickable.VerticalFlick:Flickable.HorizontalFlick
        ScrollBar.horizontal:CScrollBar { policy:attachmentScroll.contentWidth>attachmentScroll.width?ScrollBar.AlwaysOn:ScrollBar.AsNeeded }
        ScrollBar.vertical:CScrollBar {}
        Flow {
            id:attachmentRow;spacing:Theme.space2
            width:attachmentScroll.wraps?attachmentScroll.width:Math.max(0,chat.attachments.length*(Theme.fieldWidth+Theme.space2)-Theme.space2)
            Repeater {
                model:chat.attachments
                Rectangle {
                    required property var modelData;required property int index
                    objectName:"attachmentChip_"+modelData.id
                    width:Theme.fieldWidth;height:Theme.attachmentThumbnail+Theme.space3;radius:Theme.radiusControl;color:Theme.surface;border.color:Theme.border
                    Accessible.role:Accessible.StaticText;Accessible.name:"Attachment "+modelData.name
                    HoverHandler { id:chipHover }
                    CTip { visible: chipHover.hovered; text: modelData.name+" · "+Math.ceil(modelData.size/1024)+" KiB" }
                    Image { x: Theme.space1;y: Theme.space1;width:Theme.attachmentThumbnail;height:Theme.attachmentThumbnail;fillMode:Image.PreserveAspectFit;visible:parent.modelData.kind==="image";source:visible?"file://"+parent.modelData.path:"";asynchronous:true }
                    Text { x:parent.modelData.kind==="image"?Theme.attachmentThumbnail+Theme.space3:Theme.space2;y: Theme.space2;width:parent.width-x-Theme.fieldActionInset;text:parent.modelData.name;elide:Text.ElideMiddle;color:Theme.text;font.pixelSize:Theme.caption }
                    Text { x:parent.modelData.kind==="image"?Theme.attachmentThumbnail+Theme.space3:Theme.space2;y:Theme.space6;text:Math.ceil(parent.modelData.size/1024)+" KiB";color:Theme.muted;font.pixelSize:Theme.caption }
                    CButton { anchors.right:parent.right;anchors.verticalCenter:parent.verticalCenter;text:"×";quiet:true;implicitWidth:Theme.compactHeight;Accessible.name:"Remove "+parent.modelData.name;onClicked:chat.attachments=chat.attachments.filter((a,i)=>i!==parent.index) }
                }
            }
        }
    }
    Flow {
        objectName:"originalFileChips";visible:chat.originalFiles.length>0;Layout.fillWidth:true;spacing:Theme.space2
        Repeater { model:chat.originalFiles
            Rectangle { required property var modelData;required property int index
                width:Math.min(originalLabel.implicitWidth+2*Theme.minimumTarget,Theme.menuMaxHeight);height:Theme.compactHeight;radius:Theme.radiusChip;color:Theme.surface;border.color:Theme.border
                Accessible.role:Accessible.StaticText;Accessible.name:"Original PDF "+modelData.name
                CIcon { x:Theme.space2;anchors.verticalCenter:parent.verticalCenter;width:Theme.iconSmall;height:Theme.iconSmall;name:"file" }
                Text { id:originalLabel;x:Theme.labelIndent;anchors.verticalCenter:parent.verticalCenter;width:parent.width-x-Theme.labelIndent;text:"Original · "+parent.modelData.name;elide:Text.ElideMiddle;color:Theme.text;font.pixelSize:Theme.caption }
                CButton { anchors.right:parent.right;anchors.verticalCenter:parent.verticalCenter;text:"×";quiet:true;implicitWidth:Theme.compactHeight;implicitHeight:Theme.compactHeight;Accessible.name:"Remove original PDF "+parent.modelData.name;onClicked:WorkbenchState.setOriginalFiles(App.selectedId,chat.originalFiles.filter((file,i)=>i!==parent.index)) }
            }
        }
    }
    CText { visible:chat.originalFiles.length>0;text:"Original PDFs upload through this conversation’s selected provider account when you send.";color:Theme.amber;font.pixelSize:Theme.caption;wrapMode:Text.Wrap;Layout.fillWidth:true }
    // @ references for the next message: structured picks the broker resolves and re-checks at send.
    Flow {
        objectName:"referenceChips";visible:chat.references.length>0;Layout.fillWidth:true;spacing:Theme.space2
        Repeater {
            model:chat.references
            Rectangle {
                required property var modelData;required property int index
                objectName:"referenceChip_"+index
                width:Math.min(chipLabel.implicitWidth+2*Theme.minimumTarget+Theme.compactHeight,Theme.menuMaxHeight);height:Theme.compactHeight;radius:Theme.radiusChip;color:Theme.surface;border.color:Theme.border
                Accessible.role:Accessible.StaticText;Accessible.name:"Reference "+modelData.label
                CButton { objectName:"referenceShow_"+parent.index;visible:parent.modelData.kind==="mc_evidence";anchors.right:parent.right;anchors.rightMargin:Theme.compactHeight;anchors.verticalCenter:parent.verticalCenter;iconName:"search";quiet:true;implicitWidth:Theme.compactHeight;implicitHeight:Theme.compactHeight;help:"Show what this adds to the message";Accessible.name:help;onClicked:evidenceDialog.show(parent.modelData) }
                CButton { objectName:"referenceKeep_"+parent.index;visible:parent.modelData.kind!=="mc_evidence";anchors.right:parent.right;anchors.rightMargin:Theme.compactHeight;anchors.verticalCenter:parent.verticalCenter;iconName:"star";quiet:true;implicitWidth:Theme.compactHeight;implicitHeight:Theme.compactHeight;help:"Keep for every message here";Accessible.name:help
                    onClicked:referenceRpc.call("references.keep",{sessionId:App.selectedId,ref:parent.modelData},value=>{if(value.error){chat.referenceError=String(value.error.message||value.error);return}WorkbenchState.setReferences(App.selectedId,chat.references.filter((r,i)=>i!==parent.index));App.notify("Kept for every message here. Change it in Context.")}) }
                CIcon { x: Theme.space2;anchors.verticalCenter:parent.verticalCenter;width:Theme.iconSmall;height:Theme.iconSmall;name:modelData.kind==="folder"?"projects":modelData.kind==="artifact"?"image":modelData.kind==="collection"?"memory":modelData.kind==="conversation"?"chat":"file" }
                Text { id:chipLabel;x:Theme.labelIndent;anchors.verticalCenter:parent.verticalCenter;width:parent.width-x-Theme.labelIndent-Theme.compactHeight;text:"@"+parent.modelData.label;elide:Text.ElideMiddle;color:Theme.text;font.family:Theme.font;font.pixelSize:Theme.caption }
                CButton { anchors.right:parent.right;anchors.verticalCenter:parent.verticalCenter;text:"×";quiet:true;implicitWidth:Theme.compactHeight;implicitHeight:Theme.compactHeight;Accessible.name:"Remove reference "+parent.modelData.label
                    onClicked:WorkbenchState.setReferences(App.selectedId,chat.references.filter((r,i)=>i!==parent.index)) }
            }
        }
    }
    // The attached Minecraft report as the model would receive it, with private text already removed.
    CDialog {
        id:evidenceDialog;objectName:"evidenceDialog";property var value:({});property string failure:""
        function show(ref) { value=({});failure="";accessibleTitle=ref.label;open();referenceRpc.call("mc.evidence.preview",{sessionId:App.selectedId,id:ref.id},result=>{if(result.error)failure=String(result.error.message||result.error);else value=result}) }
        CText { text:evidenceDialog.value.label||evidenceDialog.accessibleTitle;font.pixelSize:Theme.title;font.weight:Font.DemiBold }
        CText { visible:!!evidenceDialog.value.policy;text:evidenceDialog.value.policy?.cloud?"May go to any model this conversation uses.":evidenceDialog.value.policy?.remote?"May go to models on this computer or your own servers.":"May only go to models on this computer.";color:Theme.muted;font.pixelSize:Theme.caption }
        CText { visible:!!evidenceDialog.failure;text:evidenceDialog.failure;color:Theme.danger;font.pixelSize:Theme.secondary }
        CText { objectName:"evidenceText";text:evidenceDialog.value.text||"";font.family:Theme.mono;font.pixelSize:Theme.caption;wrapMode:Text.WrapAnywhere }
        CButton { text:"Close";Layout.fillWidth:true;onClicked:evidenceDialog.close() }
    }
    // What the references would add to the message, checked now and again when it is sent.
    CText { objectName:"referencePreview";visible:chat.references.length>0&&!!chat.referencePreview;Layout.fillWidth:true;font.pixelSize:Theme.caption
        color:chat.referencePreview.startsWith("Cannot")?Theme.amber:Theme.muted;text:chat.referencePreview }
    CText { objectName:"referenceError";visible:!!chat.referenceError;text:chat.referenceError;color:Theme.danger;Layout.fillWidth:true;font.pixelSize:Theme.secondary;Accessible.role:Accessible.AlertMessage }
    CText { objectName:"submissionError";visible:!!chat.submissionError;text:chat.submissionError;color:Theme.danger;Layout.fillWidth:true;font.pixelSize:Theme.secondary;Accessible.role:Accessible.AlertMessage }
    Flow {
        visible: chat.suggestions.length > 0; Layout.fillWidth:true; spacing:Theme.space1
        Repeater {
            model: chat.suggestions
            CButton {
                required property var modelData
                text:modelData.name; help:modelData.label; implicitHeight:Theme.compactHeight
                focusPolicy:Qt.NoFocus; onClicked:chat.runCommand(modelData)
            }
        }
    }
    CFrame {
        large: true
        visible: !!App.session.id
        id:composerCard;objectName:"composerCard"
        property bool expandedEditor: false
        readonly property int minimumHeight: (chat.height < Theme.wideToolbar ? Theme.composerCompact : Theme.composerNormal)
                + (composerActions.folded ? extras.height + Theme.space1 : 0)
        readonly property real heightLimit: Math.max(minimumHeight, chat.height * (expandedEditor ? .72 : .48))
        readonly property real automaticHeight: Math.min(Math.max(minimumHeight, chat.height * .30), Math.max(minimumHeight, composer.contentHeight + composer.topPadding + composer.bottomPadding + composerActions.implicitHeight + 3 * Theme.space3))
        Layout.fillWidth:true;Layout.minimumHeight:minimumHeight;implicitHeight:Math.max(minimumHeight,Math.min(heightLimit,expandedEditor ? heightLimit : WorkbenchState.layout.composerHeight || automaticHeight));radius:Theme.radiusPanel;color:Theme.original ? Theme.surface : Theme.raised;border.color:composer.visualFocus?Theme.focus:composer.activeFocus?Theme.tileEdge:Theme.line;border.width:Theme.hairline
        Accessible.role:Accessible.Grouping;Accessible.name:"Message composer"
        DropArea {
            anchors.fill:parent;enabled:composer.enabled
            onDropped:drop=>{
                if(drop.hasUrls){
                    if(!App.connected){chat.attachmentError="Reconnect to attach files.";return}
                    for(const url of drop.urls){const value=String(url);if(value.startsWith("file://"))chat.importAttachment(decodeURIComponent(value.slice(7)))}
                }else if(drop.hasText)composer.insert(composer.cursorPosition,drop.text)
                drop.acceptProposedAction()
            }
        }
        PaneGrip {
            objectName: "composerResize"; showIdleIndicator: false; anchors.top: parent.top; width: parent.width; height: Theme.space3; z: 1
            coordinateSpace: chat; label: qsTr("Resize message composer"); vertical: true; reversed: true
            extent: composerCard.height; minimum: composerCard.minimumHeight; maximum: composerCard.heightLimit
            onResized: size => WorkbenchState.layout.composerHeight = size
            onResetRequested: WorkbenchState.layout.composerHeight = 0
        }
        ScrollView {
            background: CSlot { visible: Theme.original; highlighted: composer.activeFocus }
            id: composerViewport
            anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
            anchors.bottom: composerActions.top
            anchors.margins: Theme.space3
            clip: true
            contentWidth:availableWidth;ScrollBar.horizontal.policy:ScrollBar.AlwaysOff;ScrollBar.vertical:CScrollBar{}
            TextArea {
                id: composer; objectName:"composer"; enabled: !!App.session.id && !chat.linked && chat.draftHydrated; placeholderText: chat.linked ? "Continue in the linked terminal" : !App.session.id ? "Start a session to send a message" : chat.width>=Theme.formBreakpoint ? "Tell me what you have in mind…" : chat.sendHint
                onEnabledChanged:if(enabled&&chat.pendingFocusSession&&chat.pendingFocusSession===App.selectedId){
                    chat.pendingFocusSession=""
                    if(chat.visible&&(!Window.window?.activeFocusItem||Window.window.activeFocusItem===chat.priorFocusItem))forceActiveFocus()
                }
                Accessible.name: "Message"; Accessible.description: chat.sendHint
                color: Theme.white; placeholderTextColor: Theme.hint; selectionColor: Theme.selectionFill; selectedTextColor:Theme.selectionInk;font.pixelSize: Theme.message; font.family: Theme.bodyFont
                padding: Theme.space2
                // Moving to another control keeps the selection, so it survives switching surfaces too.
                wrapMode: TextEdit.Wrap; selectByMouse: true; persistentSelection: true; background: null
                onTextChanged: { if(App.session.id&&!chat.loadingDraft)draftTimer.restart();if(!chat.loadingDraft){chat.editorGeneration++;const hadIntent=!!chat.pendingSendIntent;chat.setSubmissionError(App.selectedId,"");if(hadIntent)chat.cancelPendingSend("Message changed before sending. Press Send again.");chat.updateMention()} }
                onCursorPositionChanged: { if(!chat.restoringView&&!chat.restoringEditor&&!chat.loadingDraft)chat.viewPristine=false;chat.trackEditorView();if(!chat.loadingDraft)chat.updateMention() }
                onSelectionStartChanged:chat.trackEditorView()
                onSelectionEndChanged:chat.trackEditorView()
                // Tab and Shift+Tab move on to the composer's buttons and back; they never insert a tab.
                Keys.onTabPressed: event => { if(referencePicker.opened){referencePicker.accept();event.accepted=true;return} const next=composer.nextItemInFocusChain(true); if(next&&next!==composer)next.forceActiveFocus(Qt.TabFocusReason); event.accepted=true }
                Keys.onBacktabPressed: event => { const previous=composer.nextItemInFocusChain(false); if(previous&&previous!==composer)previous.forceActiveFocus(Qt.BacktabFocusReason); event.accepted=true }
                Keys.onPressed: event => {
                    if(referencePicker.opened&&[Qt.Key_Up,Qt.Key_Down,Qt.Key_Return,Qt.Key_Enter,Qt.Key_Escape].includes(event.key)){
                        if(event.key===Qt.Key_Up)referencePicker.move(-1);else if(event.key===Qt.Key_Down)referencePicker.move(1);else if(event.key===Qt.Key_Escape)referencePicker.close();else referencePicker.accept()
                        event.accepted=true;return
                    }
                    if(event.matches(StandardKey.Paste)){chat.pasteClipboard();event.accepted=true}
                    // Settings › Application chooses the send key; an unhandled Return inserts a line.
                    else if((event.key===Qt.Key_Return||event.key===Qt.Key_Enter)&&!composer.inputMethodComposing&&chat.sendsOn(event.modifiers)){
                        event.accepted=true
                        if(!event.isAutoRepeat)chat.send()
                    }
                }
            }
        }
    ColumnLayout {
        id:composerActions
        anchors.left:parent.left;anchors.right:parent.right;anchors.bottom:parent.bottom
        anchors.margins: Theme.space2
        spacing:Theme.space1
        // What goes with a message sits beside the buttons while it fits, and above them when it does not: Send keeps its place.
        // The reminder of the send key gives way first.
        readonly property real needed:leftActions.implicitWidth+rightActions.implicitWidth+extras.wanted+2*Theme.space2
        readonly property bool folded:extras.wanted>0&&needed>width
        Item { id:extrasAbove;visible:composerActions.folded;Layout.fillWidth:true;implicitHeight:extras.height }
        RowLayout {
            Layout.fillWidth:true;spacing:Theme.space2
            RowLayout {
                id:leftActions;Layout.fillWidth:false;spacing:Theme.space1
                CButton {
                    visible: App.session.mode==="managed" && column.width >= Theme.fullToolbar
                    quiet:true; implicitWidth: Math.min(Theme.fieldWidth,implicitContentWidth+Theme.space6)
                    iconName:"model"; text:["Model",App.session.effort].filter(Boolean).join(" · ")
                    help:"Model, reasoning and tools"; enabled: !chat.busy && App.connected
                    onClicked:modelOptions.open()
                }
                CButton {
                    visible:column.width >= Theme.fullToolbar && !chat.busy
                    quiet:true; implicitHeight:Theme.controlHeight
                    iconName:"settings"; text:chat.hasTurnPosture ? chat.turnPosture.label : "Mode"
                    Layout.maximumWidth:Theme.fieldMedium; help:"Style and posture for this turn"
                    onClicked:sessionBehavior.openFor(App.selectedId,chat.hasTurnPosture?chat.turnPosture.id:"")
                }
                CButton { quiet:true; implicitHeight: Theme.controlHeight; text:chat.width>=Theme.toolbarBreakpoint?"Attach":"";iconName:"image";help:!App.connected?"Reconnect to attach a file":"Attach an image or text file";Accessible.name:"Attach a file";enabled:composer.enabled&&App.connected&&!App.session.temporary&&attachments.length<8;onClicked:{const p=App.chooseFile();if(p)chat.importAttachment(p)} }
                CButton { objectName:"pasteClipboard";quiet:true;implicitHeight: Theme.controlHeight; text:chat.width>=Theme.toolbarBreakpoint?"Paste":"";iconName:!text?"copy":"";help:"Paste text, images or files (Ctrl+V)";Accessible.name:"Paste from clipboard";enabled:composer.enabled;onClicked:chat.pasteClipboard() }
            }
            Item { id:extrasInline;Layout.fillWidth:true;Layout.minimumWidth:0;implicitHeight:Theme.controlHeight }
            Text { id:sendKeyHint;objectName:"sendKeyHint";visible:chat.width>=Theme.fullToolbar&&composerActions.needed+implicitWidth+Theme.space2<=composerActions.width;text:chat.sendHint;color:Theme.muted;font.family:Theme.font;font.pixelSize:Theme.caption }
            RowLayout {
                id:rightActions;Layout.fillWidth:false;spacing:Theme.space2
                CButton {
                    id:moreTools;objectName:"conversationMore";visible:!!App.session.id
                    implicitWidth:Theme.compactHeight;implicitHeight:Theme.compactHeight;leftPadding:Theme.space2;rightPadding:Theme.space2;quiet:true
                    help:qsTr("More conversation tools");Accessible.name:help
                    contentItem:CIcon { name:"more";color:Theme.text }
                    onClicked:toolsMenu.popup(moreTools,0,-toolsMenu.implicitHeight)
                }
                CButton {
                    objectName: "expandComposer"; quiet: true; implicitWidth: Theme.compactHeight
                    iconName: composerCard.expandedEditor ? "restore" : "expand"
                    help: composerCard.expandedEditor ? "Restore message editor" : "Expand message editor"
                    onClicked: { composerCard.expandedEditor = !composerCard.expandedEditor; composer.forceActiveFocus() }
                }
                CButton { objectName:"stopMessage";visible:chat.busy;enabled:App.connected&&App.session.status!=="stopping";text:App.session.status==="stopping"?"Stopping…":"Stop";implicitWidth:App.session.status==="stopping"?Theme.editorShort:2*Theme.compactHeight;leftPadding:Theme.space2;rightPadding:Theme.space2;font.pixelSize:Theme.body;help:App.connected?"Stop":"Stop is available once PAL reconnects";Accessible.name:App.session.status==="stopping"?qsTr("Stopping"):qsTr("Stop response");danger:true;onClicked:App.rpc("session.stop",{id:App.selectedId}) }
                CButton {
                    id:sendButton;objectName:"sendMessage";implicitHeight: Theme.controlHeight; font.pixelSize: Theme.body; visible:!chat.busy||chat.canSendWhileBusy
                    implicitWidth: chat.busy || Theme.original ? Theme.thumbCompact : Theme.controlHeight;iconName:chat.busy||Theme.original?"":"send";leftPadding:Theme.space2;rightPadding:Theme.space2
                    help:(chat.busy?"Queue message after this turn":"Send")+(chat.sendKey==="button"?"":" ("+chat.sendKeyName+")")+" · "+chat.newLineHint;Accessible.name:chat.busy?qsTr("Queue message"):qsTr("Send")
                    prominent:true
                    enabled:composer.enabled && chat.sendRequest < 0 && !chat.draftConflict && !chat.importingAttachments && !chat.sendUnconfirmed && composer.text.trim().length > 0 && App.connected
                    onClicked:chat.send()
                    text: chat.busy ? qsTr("Queue") : Theme.original ? qsTr("Send") : ""
                }
            }
        }
    }
    Flow {
        id:extras;objectName:"composerExtras"
        // The width they ask for on one line, whichever line they are on.
        readonly property real wanted:{let total=0;for(const item of children)if(item.shown)total+=item.implicitWidth+spacing;return Math.max(0,total-spacing)}
        parent:composerActions.folded?extrasAbove:extrasInline
        width:parent.width;y:(parent.height-height)/2;spacing:Theme.space2
        CButton { readonly property bool shown:attachments.length>0;visible:shown;text:chat.width>=Theme.formBreakpoint?"Clear":"×";help:"Clear attachments";Accessible.name:"Clear attachments";onClicked:attachments=[] }
        CCheckBox { id:searchThisTurn;implicitWidth:implicitContentWidth+leftPadding+rightPadding;implicitHeight:Theme.controlHeight;objectName:"searchThisTurn";readonly property bool shown:chat.providerTrait.webSearch===true&&App.state.settings?.webSearch?.enabled===true;visible:shown;text:chat.width>=Theme.formBreakpoint?"Search web":"Web";enabled:composer.enabled&&(!chat.busy||chat.canSendWhileBusy)&&!App.state.settings?.paused;Accessible.name:"Search web for this message";Accessible.description:"Search uses the next message as a public query, up to 500 characters";CTip { visible: searchThisTurn.hovered; text: searchThisTurn.Accessible.description } onToggled:{chat.viewPristine=false;chat.editorGeneration++;chat.cancelPendingSend("Web search setting changed before sending. Press Send again.")} }
        CButton { id:sourcesButton;objectName:"searchSources";readonly property bool shown:searchThisTurn.shown&&searchThisTurn.checked;visible:shown;quiet:true;implicitHeight:Theme.controlHeight;font.pixelSize:Theme.secondary;text:chat.sourcesLabel();help:"Limit this search to sites or a time range";Accessible.name:"Search sources";onClicked:sourcesDialog.openFor(App.selectedId) }
        CButton { objectName:"turnPostureChip";readonly property bool shown:chat.hasTurnPosture;visible:shown;quiet:true;implicitHeight:Theme.controlHeight;font.pixelSize:Theme.secondary;text:(chat.width>=Theme.formBreakpoint?"Next: ":"")+chat.turnPosture.label+"  ×";help:"The next message uses the "+chat.turnPosture.label+" posture. Click to remove it.";Accessible.name:"Remove the posture for the next message";onClicked:chat.setTurnPosture(App.selectedId,null) }
    }
    }
    Connections {
        target:App
        function onStateChanged(){
            if(!App.connected||App.brokerUnresponsive){
                if(chat.pendingSendIntent)chat.cancelPendingSend("Connection lost before sending. Press Send again.")
            }
        }
    }
    }
    }
    CDialog {
        id:providerProblem
        CText { text:App.session.status==="interrupted"?"Turn interrupted":"Conversation details";font.pixelSize:Theme.title;font.weight:Font.DemiBold;Accessible.role:Accessible.Heading }
        CTextArea { Layout.fillWidth:true;readOnly:true;text:App.session.error||"";Accessible.name:"Diagnostic detail" }
        CText { text:"Your conversation history is available. Review the provider connection or return to the message box."; color:Theme.muted }
        footerContent:Component { RowLayout {
            CButton { Layout.fillWidth:true;text:"Provider settings";onClicked:{providerProblem.close();chat.navigateRequested("connections")} }
            CButton { Layout.fillWidth:true;text:"Back to chat";prominent:true;onClicked:{providerProblem.close();chat.focusComposer()} }
        } }
    }
    // Secondary conversation actions share one menu beside Send on every surface.
    CMenu {
        id:toolsMenu;objectName:"conversationToolsMenu"
        CMenuItem { objectName:"menuModelOptions";text:"Model";visible:App.session.mode==="managed";enabled:!chat.busy&&App.connected;onTriggered:modelOptions.open() }
        CMenuItem { objectName:"menuHandoff";text:"Handoff";onTriggered:handoffDialog.open() }
        CMenuItem { objectName:"menuInbox";text:"Inbox · "+(App.state.completions||[]).length;onTriggered:inbox.open() }
        CMenuItem { objectName:"menuMemoryReview";text:"Memory review";onTriggered:memoryReview.open() }
        CMenuItem { objectName:"menuContext";text:"Context";onTriggered:contextDrawer.open() }
        CMenuItem { objectName:"menuBookmarks";text:"Bookmarks…";onTriggered:pinnedReplies.openPinned() }
        CMenuItem { objectName:"menuClock";text:"Clock and time zone…";onTriggered:chat.navigateRequested("clock") }
        CMenuItem { objectName:"menuStyle";text:"Style and posture…";onTriggered:sessionBehavior.openFor(App.selectedId,chat.hasTurnPosture?chat.turnPosture.id:"") }
        CMenuItem { objectName:"menuExportFolded";text:"Export conversation…";onTriggered:exportDialog.openFor(App.selectedId,[]) }
        CMenuItem { objectName:"menuTimedMedia";text:"Generate video or music…";visible:!App.session.temporary;onTriggered:timedMedia.openFresh() }
        CMenuItem { objectName:"menuCollectionsFolded";text:"Document collections…";onTriggered:collections.openFor(App.selectedId) }
        CMenuItem { text:"Recover submission";visible:!!chat.recoverable.text&&chat.recoverable.state!=="accepted";onTriggered:submissionRecovery.open() }
        CMenuItem { text:"Terminal";visible:chat.linked;onTriggered:App.rpc("session.terminal",{id:App.selectedId}) }
    }
    // One send-key policy for the compact panel and the workspace, which share this composer.
    readonly property string sendKey:["enter","ctrlEnter","button"].indexOf(App.state.settings?.sendKey)>=0?App.state.settings.sendKey:"enter"
    readonly property string sendKeyName:sendKey==="ctrlEnter"?"Ctrl+Enter":"Enter"
    readonly property string newLineHint:sendKey==="enter"?"Shift+Enter new line":"Enter new line"
    readonly property string sendHint:sendKey==="button"?"Send button sends · Enter new line":sendKeyName+" sends · "+newLineHint
    RpcClient { id:referenceRpc; scope: App.selectedId }
    RpcClient { id:pinRpc }
    function insertPendingImageText() {
        if (!visible || !composer.enabled || !draftHydrated || draftSession !== App.selectedId) return
        const text = WorkbenchState.takeImageText(draftSession)
        if (text) composer.insert(composer.cursorPosition, (composer.text ? "\n" : "") + text)
    }
    readonly property bool canInsertImageText: visible && composer.enabled && draftHydrated && draftSession === App.selectedId
    onCanInsertImageTextChanged: if (canInsertImageText) Qt.callLater(insertPendingImageText)
    Connections { target: WorkbenchState; function onPendingImageTextChanged() { Qt.callLater(chat.insertPendingImageText) } }
    Connections { target:WorkbenchState;function onInsertIntoComposer(sessionId,text){if(sessionId!==App.selectedId||!composer.enabled)return;composer.insert(composer.cursorPosition,(composer.text&&!/\s$/.test(composer.text.slice(0,composer.cursorPosition))?"\n":"")+text)} }
    ReferencePicker {
        id:referencePicker;parent:composerCard;sessionId:App.selectedId
        x:0;y:-height-Theme.space1;width:Math.min(composerCard.width,Theme.panelWidth)
        onChosen:candidate=>chat.chooseReference(candidate)
    }
    // An @ at the start of a word opens the picker; the text after it filters the suggestions.
    function updateMention(){
        if(!chat.referencesSupported||!composer.activeFocus){if(referencePicker.opened)referencePicker.close();mentionStart=-1;return}
        const match=/(^|\s)@([^\s@]{0,60})$/.exec(composer.text.slice(0,composer.cursorPosition))
        if(!match){if(referencePicker.opened)referencePicker.close();mentionStart=-1;return}
        mentionStart=composer.cursorPosition-match[2].length-1;referencePicker.query=match[2]
        if(!referencePicker.opened)referencePicker.open()
    }
    // The pick becomes a structured reference; the text keeps a readable @name in place of what was typed.
    function chooseReference(candidate){
        const sessionId=App.selectedId,end=composer.cursorPosition
        const liveMention=/(^|\s)@([^\s@]{0,60})$/.exec(composer.text.slice(0,end))
        // Recompute from the live editor. Cursor/text notifications can overtake a picker click,
        // so the cached start is only a fallback and must not leave the typed @ behind.
        let start=liveMention?end-liveMention[2].length-1:mentionStart
        // A picker selection can arrive after the cached mention boundary. Absorb any
        // adjacent marker left immediately before that boundary instead of producing @@name.
        while(start>0&&composer.text.charAt(start-1)==="@")--start
        referencePicker.close();mentionStart=-1
        if(start<0||end<start)return
        const label="@"+candidate.label.replace(/\s+/g," ")+" "
        composer.remove(start,end);composer.insert(start,label);composer.cursorPosition=start+label.length
        pinRpc.call("references.pin",{sessionId:sessionId,ref:candidate.ref},value=>{
            if(value.error){if(sessionId===App.selectedId)chat.referenceError=chat.describeError(value.error);return}
            if(sessionId===App.selectedId)chat.referenceError=""
            const current=WorkbenchState.referencesFor(sessionId)
            if(current.length>=8){if(sessionId===App.selectedId)chat.referenceError="Reference up to 8 items in one message.";return}
            const key=JSON.stringify(Object.assign({},value,{label:"",version:""}))
            if(!current.some(r=>JSON.stringify(Object.assign({},r,{label:"",version:""}))===key))WorkbenchState.setReferences(sessionId,current.concat([value]))
        })
    }
    function sendsOn(modifiers){
        if(modifiers&Qt.ShiftModifier)return false
        if(sendKey==="enter")return true
        return sendKey==="ctrlEnter"&&!!(modifiers&Qt.ControlModifier)
    }
    function captureSendIntent(saveRequestId){
        const ids=attachmentIds().slice()
        const refs=references.map(r=>Object.freeze(Object.assign({},r)))
        const origFiles=originalFiles.map(file=>Object.freeze(Object.assign({},file)))
        const webOn=searchThisTurn.visible&&searchThisTurn.checked
        const constraints=webOn&&hasWebSources?webConstraints():null
        return Object.freeze({
            sessionId:App.selectedId,
            saveRequestId:saveRequestId,
            editorGeneration:editorGeneration,
            text:composer.text,
            attachmentIds:Object.freeze(ids),
            attachmentIdsJson:JSON.stringify(ids),
            references:Object.freeze(refs),
            referencesJson:JSON.stringify(references),
            originalFiles:Object.freeze(origFiles),
            originalFilesJson:JSON.stringify(originalFiles),
            posture:hasTurnPosture?turnPosture.id:"",
            webSearch:webOn,
            webConstraints:constraints?Object.freeze(constraints):null,
            webConstraintsJson:JSON.stringify(constraints||{})
        })
    }
    function dispatchCapturedSend(intent,expectedRevision){
        if(!intent)return
        if(intent.sessionId!==App.selectedId||intent.sessionId!==draftSession||!surfaceVisible)return
        const webOn=searchThisTurn.visible&&searchThisTurn.checked
        const currentConstraints=webOn&&hasWebSources?webConstraints():null
        const unchanged=editorGeneration===intent.editorGeneration
            &&composer.text===intent.text
            &&JSON.stringify(attachmentIds())===intent.attachmentIdsJson
            &&JSON.stringify(references)===intent.referencesJson
            &&JSON.stringify(originalFiles)===intent.originalFilesJson
            &&(hasTurnPosture?turnPosture.id:"")===intent.posture
            &&webOn===intent.webSearch
            &&JSON.stringify(currentConstraints||{})===intent.webConstraintsJson
        if(!unchanged||composer.inputMethodComposing){
            setSubmissionError(intent.sessionId,"Message changed before sending. Press Send again.")
            return
        }
        if(!draftHydrated||!App.connected||sendRequest>=0||!App.session.id||(busy&&!canSendWhileBusy)||linked||draftConflict||importingAttachments||sendUnconfirmed||!intent.text.trim()||draftRevision!==expectedRevision){
            setSubmissionError(intent.sessionId,"Conversation state changed before sending. Review and press Send again.")
            return
        }
        draftTimer.stop()
        pendingText=intent.text;pendingSession=intent.sessionId;pendingTurn=App.session.turnId||"";pendingTime=Date.now()
        pendingAttachments=intent.attachmentIdsJson;recordOwn(pendingText,pendingAttachments)
        const params={id:pendingSession,text:intent.text,attachmentIds:intent.attachmentIds.slice(),webSearch:intent.webSearch,expectedDraftRevision:expectedRevision}
        if(intent.posture)params.posture=intent.posture
        if(intent.webSearch&&intent.webConstraints)params.webConstraints=Object.assign({},intent.webConstraints)
        if(intent.references.length)params.references=intent.references.map(r=>Object.assign({},r))
        if(intent.originalFiles.length){
            const originalFiles=intent.originalFiles
            params.originalFiles=originalFiles.map(file=>file.id)
        }
        pendingReferences=intent.referencesJson;pendingOriginalFiles=intent.originalFilesJson;referenceError="";setSubmissionError(pendingSession,"")
        sendRequest=App.rpc("session.send",params);jumpToLatest()
    }
    function send(){
        const command = commands.find(c=>c.name===composer.text)
        if (command) { runCommand(command); return }
        if(!draftHydrated||!App.connected||sendRequest>=0||!App.session.id||(busy&&!canSendWhileBusy)||linked||draftConflict||importingAttachments||sendUnconfirmed||composer.inputMethodComposing||!composer.text.trim())return
        const inflightKey=Object.keys(draftRequests).find(id=>draftRequests[id].session===draftSession)
        if(inflightKey!==undefined){
            const reqId=Number(inflightKey)
            if(pendingSendIntent&&pendingSendIntent.saveRequestId===reqId&&pendingSendIntent.sessionId===App.selectedId&&pendingSendIntent.editorGeneration===editorGeneration)return
            pendingSendIntent=captureSendIntent(reqId)
            return
        }
        const intent=captureSendIntent(-1)
        dispatchCapturedSend(intent,draftRevision)
    }
    Timer { id:draftTimer;interval:600;onTriggered:chat.saveDraft(false) }
    Timer { id:editorRestoreTimer;interval:0;onTriggered:chat.applyEditorRestore() }
    Timer { id:anchorTracker;interval:150;onTriggered:chat.trackedAnchor=chat.computeAnchor()||chat.trackedAnchor }
    Timer {
        id: anchorTimeout
        interval: 5000
        onTriggered: {
            chat.pendingAnchor = null
            chat.follow = true
            chat.followLatest()
        }
    }
    Timer {
        id:anchorSettle;interval:50;repeat:true
        onTriggered:{
            const settling=chat.settlingAnchor
            if(!settling||!chat.viewPristine||scroll.moving){stop();chat.settlingAnchor=null;return}
            const row=App.transcriptRow(settling.id)
            if(row>=0){chat.restoringView=true;chat.placeAnchor(row,settling.offset);chat.restoringView=false}
            if(--settling.passes<=0){stop();chat.settlingAnchor=null;chat.trackedAnchor=chat.computeAnchor()||chat.trackedAnchor}
        }
    }
    // Edits shorter than the debounce are saved before this host hides, expands or quits,
    // so the other window loads the newest draft rather than an older one.
    Connections { target:App;function onFlushDrafts(){draftTimer.stop();chat.saveDraft(true)} }
    Connections {
        target:App
        function onStateChanged(){
            if(!chat.draftSession||chat.draftSession!==App.selectedId||chat.draftSession!==App.session.id)return
            if(App.session.draftIncluded===false)return
            // Hydration carries the saved view too.  Continue into the incoming-view
            // handling below so a freshly opened surface restores its anchor.
            if(!chat.draftHydrated)chat.loadDraft()
            if(!chat.draftHydrated)return
            if(Object.keys(chat.attachmentRequests).some(id=>chat.attachmentRequests[id]===chat.draftSession))return
            if(Object.keys(chat.draftRequests).some(id=>chat.draftRequests[id].session===chat.draftSession))return
            if(chat.unconfirmedSend&&chat.sendRequest<0)chat.settleUnconfirmedSend()
            const revision=App.session.draftRevision||"0"
            if(revision!==chat.draftRevision){
                // The send in flight clears the draft; its result reconciles the composer.
                if(chat.sendRequest>=0)return
                const brokerText=App.session.draft||"",brokerAttachments=JSON.stringify((App.session.draftAttachments||[]).map(a=>a.id))
                if(!chat.draftDirty()||(composer.text===brokerText&&JSON.stringify(chat.attachmentIds())===brokerAttachments))chat.loadDraft()
                else if(chat.unconfirmedSend&&chat.unconfirmedSend.session===chat.draftSession&&!brokerText&&brokerAttachments==="[]"&&composer.text===chat.unconfirmedSend.text){
                    // The send whose reply was lost did go through: the broker cleared this draft.
                    chat.loadingDraft=true;composer.text="";chat.attachments=[];chat.loadingDraft=false;searchThisTurn.checked=false;chat.loadDraft()
                }
                else if(chat.ownsBrokerDraft())chat.adoptBrokerDraft()
                else {chat.draftConflict=true;draftTimer.stop();return}
            }
            // Text typed while the broker was away is saved once it is back, by this live composer.
            if(App.connected&&!chat.draftConflict&&chat.draftDirty()){App.takeOfflineDraft(chat.draftSession);if(!draftTimer.running)draftTimer.restart()}
            // The surface this one replaced may save its view just after this one opened.
            const incoming=chat.viewKey(App.session.view)
            if(incoming!==chat.remoteView){
                chat.remoteView=incoming
                // A large transcript can finish laying out after the outgoing save
                // arrives. Local interaction, rather than elapsed time, owns the view.
                if(App.session.view&&chat.viewPristine)chat.restoreView(App.session.view)
            }
        }
        function onResult(id,value){
            const pending=chat.draftRequests[id];if(!pending)return
            const requests=Object.assign({},chat.draftRequests);delete requests[id];chat.draftRequests=requests
            if(pending.session!==chat.draftSession){
                if(chat.pendingSendIntent&&chat.pendingSendIntent.saveRequestId===id)chat.pendingSendIntent=null
                return
            }
            const matchingIntent=chat.pendingSendIntent&&chat.pendingSendIntent.saveRequestId===id?chat.pendingSendIntent:null
            // A view-only save never blocks the draft; the newer draft arrives with the next state.
            // A lost connection is not a conflict: the text stays dirty and is saved after reconnecting.
            if(value?.error){
                if(matchingIntent)chat.cancelPendingSend("Draft save failed before sending. Review your message and press Send again.")
                // A stale revision after a lost reply: the broker's text is this composer's own save.
                if(value.code==="REVISION_CONFLICT"&&chat.ownsBrokerDraft()){chat.adoptBrokerDraft();return}
                if(value.code!=="CONNECTION_LOST"&&!pending.viewOnly){chat.draftConflict=true;draftTimer.stop()}
                return
            }
            chat.draftRevision=value.draftRevision||"0";chat.draftBaseline=pending.text;chat.attachmentBaseline=pending.attachments
            chat.viewBaseline=pending.view;chat.remoteView=chat.viewKey(value.view)
            if(pending.deferred){
                if(matchingIntent)chat.pendingSendIntent=null
                return
            }
            if(matchingIntent){
                // Consume once before scheduling dispatch so no later save can revive this intent.
                chat.pendingSendIntent=null
                const ackRevision=chat.draftRevision
                Qt.callLater(()=>chat.dispatchCapturedSend(matchingIntent,ackRevision))
            }
            else if(chat.saveQueued){chat.saveQueued=false;chat.saveDraft(false)}
            else if(chat.draftDirty())draftTimer.restart()
        }
    }
    Connections {
        target:App
        function onMessagesChanged() {
            if (chat.messageTargetWaiting) { chat.messageTargetWaiting = false; Qt.callLater(chat.consumeMessageTarget) }
            if (chat.unconfirmedSend && chat.sendRequest < 0 && chat.draftSession === App.selectedId) chat.settleUnconfirmedSend()
            if (chat.pendingAnchor) Qt.callLater(chat.restoreAnchor)
            else if (chat.follow) Qt.callLater(chat.followLatest)
        }
        function onStateChanged() {
            chat.syncApprovals()
        }
    }
    function followLatest() {
        if (!visible || !follow || scroll.moving || scroll.atYEnd || scroll.height <= 0 || pendingQuestions.length) return
        if (!scroll.itemAtIndex(scroll.count - 1)) {
            // A tall reply can grow past the viewport after Markdown formatting. Jumping
            // straight to an unmeasured last row recycles that reply and starts its layout
            // over. Keep its measured end visible while the following rows are created.
            const bottom = scroll.contentY + scroll.height - 1
            const row = scroll.itemAt(1, bottom) || scroll.itemAt(1, bottom - scroll.spacing - 1)
            // If the following rows cannot all fit near the viewport, jump directly to the tail.
            if (row && row.height > scroll.height && row.y + row.height > bottom + 1
                    && (scroll.count - row.index - 1) * Theme.compactHeight <= scroll.height + scroll.cacheBuffer) {
                scroll.contentY = row.y + row.height - scroll.height / 2
                Qt.callLater(followLatest)
                return
            }
        }
        scroll.positionViewAtEnd()
    }
    function revealQuestion() {
        if (visible && follow && !scroll.moving && pendingQuestions.length && scroll.footerItem)
            scroll.contentY = Math.max(scroll.originY, Math.min(scroll.footerItem.y, scroll.originY + scroll.contentHeight - scroll.height))
    }
    onPendingQuestionsChanged: if (follow && pendingQuestions.length) Qt.callLater(revealQuestion)
    Connections {
        target:App
        function onResult(id,value){
            if(id!==chat.sendRequest)return
            const owner=chat.pendingSession
            chat.sendRequest=-1
            if(value?.error&&value.code==="CONNECTION_LOST")chat.unconfirmedSend={text:chat.pendingText,attachments:chat.pendingAttachments,session:owner,turn:chat.pendingTurn,time:chat.pendingTime,connectedAt:0}
            else if(value?.error&&owner===chat.draftSession&&chat.draftDirty())draftTimer.restart()
            if(value?.error&&value.code!=="CONNECTION_LOST")chat.setSubmissionError(owner,value.error)
            if(!value?.error&&JSON.stringify(WorkbenchState.referencesFor(owner))===chat.pendingReferences)WorkbenchState.setReferences(owner,[])
            if(!value?.error&&JSON.stringify(WorkbenchState.originalFilesFor(owner))===chat.pendingOriginalFiles)WorkbenchState.setOriginalFiles(owner,[])
            if(owner===App.selectedId&&!value?.error){
                chat.unconfirmedSend=null
                if(composer.text===chat.pendingText)composer.text=""
                if(JSON.stringify(chat.attachmentIds())===chat.pendingAttachments)chat.attachments=[]
                chat.draftRevision=App.session.draftRevision||"0";chat.draftBaseline=App.session.draft||""
                chat.attachmentBaseline=JSON.stringify((App.session.draftAttachments||[]).map(a=>a.id));chat.draftConflict=false;searchThisTurn.checked=false
            }
            if(!value?.error){chat.setSubmissionError(owner,"");chat.setTurnPosture(owner,null);chat.setWebSources(owner,null)}
        }
    }
    Connections { target:App;function onAttachmentRequested(path){chat.importAttachment(path)} }
    Connections { target:App;function onResult(id,value){if(!(id in chat.attachmentRequests))return;const owner=chat.attachmentRequests[id],next=Object.assign({},chat.attachmentRequests);delete next[id];chat.attachmentRequests=next;if(owner!==App.selectedId){if(!value?.error){App.rpc("attachments.keepInDraft",{sessionId:owner,attachmentId:value.id});App.notify("Attachment saved in its original conversation’s draft.")}return}if(value?.error)chat.attachmentError=String(value.error.message||value.error);else {if(!chat.attachments.some(a=>a.id===value.id))chat.attachments=chat.attachments.concat([value]);chat.draftRevision=App.session.draftRevision||"0";chat.attachmentBaseline=JSON.stringify((App.session.draftAttachments||[]).map(a=>a.id));if((App.session.draft||"")!==chat.draftBaseline&&!chat.ownsBrokerDraft())chat.draftConflict=true;else{if((App.session.draft||"")!==chat.draftBaseline)chat.draftBaseline=App.session.draft||"";chat.saveDraft()}}} }
    ContextDrawer { id:contextDrawer;onClockRequested:chat.navigateRequested("clock");sessionId:App.selectedId;draftText:composer.text;attachmentIds:chat.attachmentIds() }
    Connections { target:App;function onResult(id,value){if(id===chat.recoveryRequest){chat.recoveryRequest=-1;if(chat.recoveryOwner===App.selectedId&&!value?.error)chat.recoverable=value||{}}else if(id===chat.recoveryRestoreRequest){chat.recoveryRestoreRequest=-1;if(value?.error)App.notify(String(value.error.message||value.error));else if(chat.restoreOwner===App.selectedId)chat.loadDraft()}} }
    CDialog {
        id:submissionRecovery
        CText { text:"Recover the last submission";font.pixelSize:Theme.title }
        CText { text:"The provider’s acceptance was not confirmed. Restoring this text and its attachments replaces your current draft and sends nothing. Check the transcript before sending again.";color:Theme.amber }
        CText { text:chat.recoverable.text||"";wrapMode:Text.Wrap }
        CText { text:(chat.recoverable.attachmentIds||[]).length+" retained attachments";color:Theme.muted }
        CButton { text:"Replace draft with this submission";enabled:!chat.busy;onClicked:{draftTimer.stop();chat.restoreOwner=App.selectedId;chat.recoveryRestoreRequest=App.rpc("session.recoverDraft",{id:App.selectedId,expectedRevision:chat.draftRevision});submissionRecovery.close()} }
        CButton { text:"Discard this recovery copy";onClicked:{App.rpc("session.dismissRecovery",{id:App.selectedId});chat.recoverable={};submissionRecovery.close()} }
        CButton { text:"Close";onClicked:submissionRecovery.close() }
    }
    CDialog {
        id:imagePreview;property string imagePath
        CText { text:"Share this image with "+(App.session.provider||"the provider")+"?";font.pixelSize:Theme.title;font.weight:Font.DemiBold }
        Image { id:previewImage;Layout.fillWidth:true;Layout.preferredHeight:Math.min(Theme.previewHeight,chat.height*.5);fillMode:Image.PreserveAspectFit }
        RowLayout { Layout.fillWidth:true;CButton{Layout.fillWidth:true;text:"Cancel";onClicked:imagePreview.close()}CButton{Layout.fillWidth:true;text:"Attach image";prominent: true;onClicked:{chat.importAttachment(imagePreview.imagePath);imagePreview.close()}} }
    }
    SessionModelDialog { id:modelOptions }
    CDialog {
        id:timedMedia;objectName:"timedMediaDialog"
        property int requestId:-1
        property var prepared:null
        property string error:""
        readonly property var sourceOptions:{
            const refs=WorkbenchState.referencesFor(App.selectedId).filter(ref=>ref.kind==="artifact"&&ref.artifactId&&ref.versionId).map(ref=>({artifactId:ref.artifactId,versionId:ref.versionId,label:ref.label||("Artifact "+ref.versionId.slice(0,8))}))
            const selected=WorkbenchState.imageFor(App.selectedId)
            if(selected.artifactId&&selected.versionId&&!refs.some(ref=>ref.versionId===selected.versionId))refs.unshift({artifactId:selected.artifactId,versionId:selected.versionId,label:"Selected Workbench image"})
            return [{artifactId:"",versionId:"",label:"No source file"}].concat(refs)
        }
        readonly property var source:mediaSource.currentIndex>0?sourceOptions[mediaSource.currentIndex]:null
        readonly property bool xaiEdit:mediaProvider.currentValue==="xai"&&!!source
        function openFresh(){requestId=-1;prepared=null;error="";mediaProvider.currentIndex=0;mediaKind.currentIndex=0;mediaSource.currentIndex=0;mediaPrompt.text="";mediaModel.set("gemini-omni-1.2-flash");open()}
        function prepare(){
            const params={sessionId:App.selectedId,provider:mediaProvider.currentValue,model:mediaModel.value,kind:mediaKind.currentValue,prompt:mediaPrompt.text.trim()}
            if(source)params.references=[{artifactId:source.artifactId,versionId:source.versionId}]
            if(!xaiEdit){params.duration=Number(mediaDuration.text);params.resolution=mediaResolution.text.trim();params.aspectRatio=mediaAspect.text.trim()}
            requestId=App.rpc("media.timed.prepare",params)
        }
        CText { text:"Generate timed media";font.pixelSize:Theme.title;font.weight:Font.DemiBold }
        CText { text:"Prepare a video or music operation, review its route, then confirm the potentially billed provider request. Results become immutable conversation artifacts with lineage.";color:Theme.muted;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap;Layout.fillWidth:true }
        RowLayout {
            Layout.fillWidth:true
            CComboBox { id:mediaProvider;Layout.fillWidth:true;model:[{id:"google",label:"Google"},{id:"xai",label:"xAI"},{id:"edenai",label:"Eden AI"}];textRole:"label";valueRole:"id";onActivated:{mediaModel.set(currentValue==="xai"?"grok-imagine-video":currentValue==="edenai"?"video/generation_async/bytedance":"gemini-omni-1.2-flash");if(currentValue!=="google")mediaKind.currentIndex=0;if(currentValue==="edenai")mediaSource.currentIndex=0;timedMedia.prepared=null} }
            CComboBox { id:mediaKind;Layout.fillWidth:true;model:mediaProvider.currentValue==="google"?[{id:"video.generate",label:"Video"},{id:"music.generate",label:"Music"}]:[{id:"video.generate",label:"Video"}];textRole:"label";valueRole:"id";onActivated:{if(currentValue==="music.generate"){mediaModel.set("lyria-3.5");mediaSource.currentIndex=0}else mediaModel.set(mediaProvider.currentValue==="xai"?"grok-imagine-video":mediaProvider.currentValue==="edenai"?"video/generation_async/bytedance":"gemini-omni-1.2-flash");timedMedia.prepared=null} }
        }
        ModelPicker { id:mediaModel;name:"timedMediaModel";Layout.fillWidth:true;provider:mediaProvider.currentValue||"";operation:mediaKind.currentValue||"video.generate";label:"Video or music model";maximumLength:160;onChosen:timedMedia.prepared=null }
        CTextArea { id:mediaPrompt;Layout.fillWidth:true;Layout.preferredHeight:Theme.editorShort;placeholderText:"Describe the video or music to generate";Accessible.name:"Timed media prompt" }
        CComboBox { id:mediaSource;visible:mediaProvider.currentValue!=="edenai"&&mediaKind.currentValue==="video.generate";Layout.fillWidth:true;model:timedMedia.sourceOptions;textRole:"label";Accessible.name:"Source Workbench version";onActivated:timedMedia.prepared=null }
        CText { visible:mediaSource.visible&&timedMedia.sourceOptions.length===1;text:"Pin or select an image or video version in this conversation's Workbench to use it as a source.";color:Theme.muted;font.pixelSize:Theme.caption;wrapMode:Text.Wrap;Layout.fillWidth:true }
        RowLayout {
            visible:!timedMedia.xaiEdit;Layout.fillWidth:true
            CField { id:mediaDuration;Layout.fillWidth:true;text:"5";placeholderText:"3–15 seconds";inputMethodHints:Qt.ImhDigitsOnly;Accessible.name:"Duration in seconds" }
            CField { id:mediaAspect;Layout.fillWidth:true;text:"16:9";placeholderText:"Aspect ratio";Accessible.name:"Aspect ratio" }
            CField { id:mediaResolution;Layout.fillWidth:true;text:"720p";placeholderText:"Resolution";Accessible.name:"Resolution" }
        }
        CText { visible:!!timedMedia.prepared;text:"Ready to send · "+mediaProvider.currentText+" · "+mediaKind.currentText+" · this may use provider credits";color:Theme.amber;wrapMode:Text.Wrap;Layout.fillWidth:true }
        CText { visible:!!timedMedia.error;text:timedMedia.error;color:Theme.danger;wrapMode:Text.Wrap;Layout.fillWidth:true }
        RowLayout {
            Layout.fillWidth:true
            CButton { text:"Cancel";onClicked:timedMedia.close() }
            Item { Layout.fillWidth:true }
            CButton { visible:!timedMedia.prepared;text:"Review operation";prominent: true;enabled:timedMedia.requestId<0&&mediaPrompt.text.trim().length>0&&mediaModel.value.length>0&&(timedMedia.xaiEdit||(Number(mediaDuration.text)>=3&&Number(mediaDuration.text)<=15));onClicked:timedMedia.prepare() }
            CButton { visible:!!timedMedia.prepared;text:"Confirm billed generation";enabled:timedMedia.requestId<0;onClicked:timedMedia.requestId=App.rpc("media.timed.start",{sessionId:App.selectedId,id:timedMedia.prepared.id}) }
        }
        Connections { target:App;function onResult(id,value){if(id!==timedMedia.requestId)return;timedMedia.requestId=-1;if(value?.error){timedMedia.error=String(value.error.message||value.error);return}if(!timedMedia.prepared){timedMedia.prepared=value;timedMedia.error=""}else{App.notify("Timed media generation started. Watch Workbench → Runs for its artifact.");timedMedia.close()}} }
    }
    CDialog {
        id:handoffDialog;objectName:"handoffDialog"
        property string error:""
        property var targets:(App.state.providerOrder||[]).filter(id=>id!==App.session.provider).map(id=>({id:id,displayName:(App.state.providerTraits||{})[id]?.label||Labels.provider(id)}))
        onOpened: {error="";handoffTrust.checked=false;handoffProvider.currentIndex=0;handoffText.text="Continue this work in "+(App.session.cwd||"")+".\n\n"+App.messages.filter(m=>m.role!=="tool").slice(-8).map(m=>m.role+": "+m.text).join("\n\n");if(handoffProvider.currentValue)App.rpc("provider.models",{provider:handoffProvider.currentValue})}
        CText { text:"Review context before sharing";font.pixelSize:Theme.title;font.bold:true }
        CText { text:"Choose a provider for the new conversation. Nothing is sent until you submit its draft.";color:Theme.muted;font.pixelSize:Theme.secondary }
        CComboBox { id:handoffProvider;objectName:"handoffProvider";Layout.fillWidth:true;model:handoffDialog.targets;textRole:"displayName";valueRole:"id";Accessible.name:"Handoff provider";onActivated:if(currentValue)App.rpc("provider.models",{provider:currentValue}) }
        CComboBox { id:handoffModel;visible:["local","api"].includes((App.state.providerTraits||{})[handoffProvider.currentValue]?.kind);Layout.fillWidth:true;model:(App.state.capabilities||{})[handoffProvider.currentValue]?.models||[];textRole:"displayName";valueRole:"id";Accessible.name:"Handoff model";currentIndex:Math.max(0,model.findIndex(m=>m.id===App.state.settings?.ollama?.model)) }
        CCheckBox { id:handoffTrust;objectName:"handoffTrust";visible:!App.state.settings?.bypassCliPermissions&&["codex","claude","antigravity"].includes(handoffProvider.currentValue);text:"I trust this project’s CLI configuration and hooks" }
        CText { visible:!!handoffDialog.error;text:handoffDialog.error;color:Theme.danger;font.pixelSize:Theme.secondary }
        ScrollView {
            Layout.fillWidth:true;Layout.preferredHeight:Math.min(Theme.previewHeight,chat.height*.5);clip:true;contentWidth:availableWidth
            ScrollBar.horizontal.policy:ScrollBar.AlwaysOff
            ScrollBar.vertical:CScrollBar{}
            CTextArea{id:handoffText;rightPadding:Theme.space4;font.family:Theme.font;font.pixelSize:Theme.body;wrapMode:TextEdit.Wrap;selectByMouse:true}
        }
        CButton { objectName:"handoffCreate";Layout.fillWidth:true;text:"Create handoff draft";prominent: true;enabled:App.connected&&chat.handoffRequest<0&&(!handoffTrust.visible||handoffTrust.checked)&&(!handoffModel.visible||!!handoffModel.currentValue);onClicked:{chat.handoff=handoffText.text;chat.handoffRequest=App.rpc("session.create",{provider:handoffProvider.currentValue,model:handoffModel.visible?handoffModel.currentValue:"",cwd:App.session.cwd,temporary:App.session.temporary===true,trusted:!handoffTrust.visible||handoffTrust.checked,title:"Handoff · "+App.session.title})} }
    }
    property int handoffRequest:-1
    Connections{target:App;function onResult(id,value){if(id===chat.handoffRequest){chat.handoffRequest=-1;if(value.error)handoffDialog.error=value.error;else{handoffDialog.close();composer.text=chat.handoff;App.rpc("session.draft",{id:value.id,text:chat.handoff})}}}}
    MemoryReview { id:memoryReview;sessionId:App.selectedId }
    CDialog {
        id:sourcesDialog;objectName:"searchSourcesDialog"
        property string sessionId:""
        property string error:""
        readonly property var recencies:[{id:"",label:"Any time"},{id:"day",label:"Past day"},{id:"week",label:"Past week"},{id:"month",label:"Past month"},{id:"year",label:"Past year"}]
        function openFor(id){sessionId=id;error="";const current=chat.webSources.session===id?chat.webSources:{sites:[],exclude:[],recency:""};onlySites.text=current.sites.join(", ");leaveOut.text=current.exclude.join(", ");recencyPick.currentIndex=Math.max(0,recencies.findIndex(item=>item.id===current.recency));open()}
        function domains(text){return text.split(/[\s,]+/).map(item=>item.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/\/.*$/,"").replace(/^www\./,"")).filter(item=>item.length>0)}
        CText { text:"Sources for this search";font.pixelSize:Theme.title;font.weight:Font.DemiBold }
        CText { text:"Site limits are sent to the search provider and enforced on its results. A time range is a request: providers that cannot filter by date say so in Context.";color:Theme.muted;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap;Layout.fillWidth:true }
        CField { id:onlySites;objectName:"searchOnlySites";Layout.fillWidth:true;placeholderText:"Only these sites, such as docs.python.org";Accessible.name:"Only these sites" }
        CField { id:leaveOut;objectName:"searchExcludeSites";Layout.fillWidth:true;placeholderText:"Leave out these sites";Accessible.name:"Leave out these sites" }
        CComboBox { id:recencyPick;objectName:"searchRecency";Layout.fillWidth:true;model:sourcesDialog.recencies;textRole:"label";Accessible.name:"How recent" }
        CText { visible:!!sourcesDialog.error;text:sourcesDialog.error;color:Theme.danger;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap;Layout.fillWidth:true }
        RowLayout {
            Layout.fillWidth:true
            CButton { text:"Clear";Layout.fillWidth:true;onClicked:{chat.setWebSources(sourcesDialog.sessionId,null);sourcesDialog.close()} }
            CButton {
                objectName:"searchSourcesApply";text:"Use for this search";prominent:true;Layout.fillWidth:true
                onClicked:{
                    const sites=sourcesDialog.domains(onlySites.text),exclude=sourcesDialog.domains(leaveOut.text)
                    const bad=sites.concat(exclude).find(item=>!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(item))
                    if(bad){sourcesDialog.error="“"+bad+"” is not a site domain such as docs.python.org";return}
                    if(sites.length>5||exclude.length>5){sourcesDialog.error="List up to five sites in each field";return}
                    chat.setWebSources(sourcesDialog.sessionId,{sites:sites,exclude:exclude,recency:sourcesDialog.recencies[recencyPick.currentIndex].id});sourcesDialog.close()
                }
            }
        }
    }
    PinnedReplies { id:pinnedReplies }
    SessionBehavior { id:sessionBehavior;onTurnPostureChosen:(id,label)=>chat.setTurnPosture(sessionBehavior.sessionId,{id:id,label:label}) }
    ConversationExport { id:exportDialog }
    KnowledgeCollections { id:collections }
    BranchDialog { id:branch }
    CompletionInbox { id:inbox }
    Connections { target:App;function onResult(id,value){
        if(id===chat.taskProposalRequest){chat.taskProposalRequest=-1;App.notify(value?.error?String(value.error.message||value.error):"Proposed as a project task. Accept it in Project workflows before it counts.");return}
        if(id!==chat.proposalRequest)return;chat.proposalRequest=-1;if(value?.error)App.notify(String(value.error.message||value.error));else memoryReview.open()} }
}
