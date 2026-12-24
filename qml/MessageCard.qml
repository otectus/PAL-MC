import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "Formatting.js" as Format
Rectangle {
    id: card
    property var message
    readonly property bool assistantReply: message.role === "assistant" && !delegation
    readonly property bool compact: width < Theme.toolbarBreakpoint
    signal quoteRequested(string text)
    signal proposalRequested(string kind)
    signal taskProposed(string text)
    signal branchRequested(string text)
    signal exportRequested()
    // Only the conversation view handles saving a message.
    property bool canExport:false
    // The owning vertical view lets code-header controls avoid materializing outside its clip.
    // Standalone cards (for example a pinned reply) leave this unset.
    property var verticalViewport: null
    property var foldedCode: ({})
    readonly property string ownerId: message.id || ""
    onOwnerIdChanged: foldedCode=({})
    function toggleCode(index,source) {
        const folds=Object.assign({},foldedCode)
        if (folds[index]) delete folds[index]
        else folds[index]=source
        foldedCode=folds
    }
    CodeViewer { id: viewer }
    property string contextCode: ""
    readonly property bool conversational: message.role !== "tool" && !workbench && !palNote
    function openActions(position, source, x, y) {
        contextCode = message.role === "tool" || workbench ? "" : App.messageCodeAt(body.textDocument, position)
        messageMenu.popup(source, x, y)
    }
    function codeHeaderVisible(headerY, headerHeight) {
        if(!verticalViewport)return true
        const trackedContentY=verticalViewport.contentY
        const point=body.mapToItem(verticalViewport,0,headerY)
        return trackedContentY>=verticalViewport.originY-1&&point.y+headerHeight>0&&point.y<verticalViewport.height
    }
    property string directory: App.session.cwd || ""
    // PAL's no-progress notice from its own tool loop (broker/tool-progress.ts): a warning, never an action.
    readonly property bool noProgress: message.role==="tool"&&String(message.text||"").startsWith("No progress detected\n")
    // PAL's own Delegation update (broker/delegation-pings.ts): a user-role row, but never the user's words.
    readonly property bool delegation: message.kind==="delegation"
    // PAL's note of the message it sent to continue a task after a provider usage limit (broker/quota.ts): PAL's words too.
    readonly property bool continuation: message.kind==="continuation"
    readonly property bool palNote: delegation || continuation
    // A Workbench row is PAL's own record of a change set, artifact or run: plain text, never the model's words.
    readonly property bool workbench: message.role==="workbench"
    property bool initiallyCollapsed: message.role === "tool" && !noProgress
    // Scroll delegates can be recycled. Keep explicit choices with the transcript, keyed by message.
    property var foldOwner: card
    property var messageFolds: ({})
    readonly property bool collapsed: foldOwner.messageFolds[message.id] ?? initiallyCollapsed
    function toggleFold() {
        const choices = Object.assign({}, foldOwner.messageFolds)
        if (collapsed !== initiallyCollapsed) delete choices[message.id]
        else choices[message.id] = !collapsed
        foldOwner.messageFolds = choices
    }
    // The stored reply keeps its memory citations; while they are hidden this card leaves them out of
    // what it shows, copies, quotes, speaks and branches. Tool output stays as it was produced.
    readonly property bool hidesCitations: message.role!=="tool"&&!workbench&&!App.showMemoryCitations
    readonly property string displayText: hidesCitations?App.displayText(message.text,false):message.text
    // A hidden host (the other PAL window) skips document formatting while a reply streams and
    // formats once when it is shown again.
    readonly property bool hostVisible: Window.window ? Window.window.visible : true
    onHostVisibleChanged: if(hostVisible)body.scheduleFormat()
    onMessageChanged: Qt.callLater(body.scheduleFormat)
    onCollapsedChanged: if(!collapsed)Qt.callLater(body.scheduleFormat)
    Connections {
        target: App
        function onThemeChanged() { body.scheduleFormat() }
    }
    Accessible.role: Accessible.Grouping
    Accessible.name: (card.workbench ? "Workbench" : card.delegation ? App.assistantName + " delegation update" : card.continuation ? App.assistantName + " automatic continuation" : card.message.role === "user" ? "Your message" : card.noProgress ? "No progress warning" : card.message.role === "tool" ? "Tool activity" : App.assistantName + " reply")
    Accessible.description: card.collapsed ? "Collapsed. Expand to read the full message." : ""
    HoverHandler { id:cardHover }
    clip: true
    readonly property bool player: message.role === "user" && !palNote
    readonly property bool record: message.role === "tool" || workbench
    readonly property color messageInk: record ? Theme.text : player ? Theme.userInk : Theme.replyInk
    readonly property int portraitGutter: avatar.width + (compact ? Theme.space2 : Theme.space3)
    color: verticalViewport ? Theme.transparent : Theme.transcript
    radius: Theme.radiusCard
    implicitHeight: Math.max(avatar.height, contents.implicitHeight) + Theme.space1
    Rectangle {
        id: avatar
        objectName: "messageAvatar_" + card.ownerId
        width: card.compact ? Theme.toolbarHeight : Theme.messageAvatar
        height: width; radius: width / 2
        x: card.player ? card.width - width : 0
        color: Theme.nameplate
        border.width: Theme.hairline; border.color: Theme.avatarEdge
        Image {
            anchors.fill: parent; anchors.margins: card.player || card.record ? Theme.space2 : Theme.space1
            source: Theme.art + (card.player ? "star" : card.record ? "settings" : "pal-robot") + ".png"
            fillMode: Image.PreserveAspectFit
            smooth: !card.player && !card.record
            mipmap: smooth
            Accessible.ignored: true
        }
    }
    ColumnLayout {
        id: contents
        x: card.player ? 0 : card.portraitGutter
        width: Math.max(0, card.width - card.portraitGutter)
        spacing: Theme.space1
        RowLayout {
            Layout.fillWidth: true; Layout.minimumWidth: 0
            layoutDirection: card.player ? Qt.RightToLeft : Qt.LeftToRight
            spacing: Theme.space1
            Rectangle {
                objectName: "messageTag_" + card.ownerId
                Layout.minimumWidth: 0
                implicitWidth: author.implicitWidth + 2 * Theme.space2
                implicitHeight: author.implicitHeight + Theme.space1
                color: Theme.nameplate
                radius: Theme.radiusChip
                Text {
                    id: author; objectName: "messageAuthor"
                    anchors.fill: parent; anchors.leftMargin: Theme.space2; anchors.rightMargin: Theme.space2
                    verticalAlignment: Text.AlignVCenter
                    text: card.workbench ? qsTr("Workbench")
                        : card.delegation ? App.assistantName + qsTr(" · Delegation update")
                        : card.continuation ? App.assistantName + qsTr(" · Automatic continuation")
                        : card.player ? qsTr("You") : card.noProgress ? qsTr("No progress detected")
                        : card.record ? qsTr("Tool activity") : App.assistantName
                    elide: Text.ElideRight; textFormat: Text.PlainText
                    color: card.player || card.noProgress ? Theme.playerName : Theme.assistantName
                    font.family: Theme.heading; font.pixelSize: Theme.messageTag
                    font.weight: Theme.typography === "Modern" ? Font.DemiBold : Font.Normal
                }
            }
            CButton{objectName:"noProgressStop";visible:card.noProgress&&card.message.sessionId===App.selectedId&&["starting","working","waiting"].indexOf(App.session.status)>=0;danger:true;text:"Stop";implicitHeight:Theme.compactHeight;help:"Stop this turn";enabled:App.connected;onClicked:App.rpc("session.stop",{id:card.message.sessionId})}
            CButton {
                id:foldButton
                objectName: "foldMessage_" + card.message.id
                visible: card.message.role === "tool" || (card.canExport && (card.collapsed || body.lineCount >= 8 || card.displayText.length >= 400))
                iconName: card.collapsed ? "chevron" : "down"; quiet: true; onDark: true; implicitHeight: Theme.compactHeight
                opacity:cardHover.hovered||activeFocus||copyButton.activeFocus||actionsButton.activeFocus?1:0
                help: card.collapsed ? qsTr("Expand message") : qsTr("Collapse message")
                Accessible.expanded: !card.collapsed; onClicked: card.toggleFold()
            }
            CButton{id:copyButton;objectName:"copyMessage_"+card.message.id;text:"";iconName:"copy";quiet:true;onDark:true;implicitHeight:Theme.compactHeight;implicitWidth:Theme.compactHeight;opacity:cardHover.hovered||activeFocus||foldButton.activeFocus||actionsButton.activeFocus?1:0;help:"Copy message";Accessible.name:"Copy message";onClicked:card.copyMessage()}
            CButton{id:actionsButton;objectName:"messageActions_"+card.message.id;text:"";iconName:"more";quiet:true;onDark:true;implicitHeight:Theme.compactHeight;implicitWidth:Theme.compactHeight;opacity:cardHover.hovered||activeFocus||foldButton.activeFocus||copyButton.activeFocus?1:0;help:"More message actions";Accessible.name:"Message actions";onClicked:card.openActions(body.cursorPosition,this,0,height)}
            Item { Layout.fillWidth: true }
        }
        Rectangle {
            id: bubble
            objectName: "messageBubble_" + card.ownerId
            readonly property int inset: card.compact ? Theme.space3 : Theme.space4
            readonly property int verticalInset: card.compact ? Theme.space2 : Theme.space3
            // Lay out the document once at the available width. Fit the bubble to the
            // longest rendered line without changing line breaks as a reply streams.
            readonly property real textWidth: Math.max(0, contents.width - 2 * inset)
            readonly property bool fullWidth: card.collapsed || body.codeHeaders.length > 0 || body.effectiveHorizontalAlignment !== TextEdit.AlignLeft
            Layout.fillWidth: true; Layout.minimumWidth: 0
            Layout.maximumWidth: fullWidth ? contents.width : Math.ceil(body.contentWidth) + 2 * inset + Theme.space1
            Layout.alignment: card.player ? Qt.AlignRight : Qt.AlignLeft
            implicitHeight: (card.collapsed ? preview.implicitHeight : messageViewport.implicitHeight) + 2 * verticalInset
            color: card.record ? Theme.raised : card.player ? Theme.userBubble : Theme.replyBubble
            radius: Theme.bubbleRadius
            topLeftRadius: card.player ? radius : Theme.space1
            topRightRadius: card.player ? Theme.space1 : radius
            // A stepped speech tail points toward the speaker without covering the text.
            Item {
                visible: !card.record
                width: Theme.space2; height: width
                x: card.player ? bubble.width : -width
                y: Theme.space2
                Rectangle { width: parent.width; height: Theme.space1; color: bubble.color }
                Rectangle { x: card.player ? 0 : Theme.space1; y: Theme.space1; width: Theme.space1; height: width; color: bubble.color }
            }
            Text {
                id: preview
                visible: card.collapsed
                x: bubble.inset; y: bubble.verticalInset
                width: Math.max(0, bubble.width - 2 * bubble.inset)
                text: card.displayText.slice(0, 240).trim().split("\n")[0]
                color: card.messageInk; textFormat: Text.PlainText
                elide: Text.ElideRight; font.family: Theme.bodyFont; font.pixelSize: Theme.message
            }
            Flickable {
                id: messageViewport; objectName: "messageViewport_" + card.ownerId
                visible: !card.collapsed
                x: bubble.inset; y: bubble.verticalInset
                width: Math.max(0, bubble.width - 2 * bubble.inset)
                implicitHeight: body.implicitHeight + (contentWidth > width ? Theme.minimumTarget : 0)
                contentWidth:Math.max(width,body.contentWidth);contentHeight:height
                flickableDirection:Flickable.HorizontalFlick;clip:true
                interactive: contentWidth > width
                boundsBehavior: Flickable.StopAtBounds
                Component.onCompleted: App.routeMessageWheel(messageViewport)
                ScrollBar.horizontal:CScrollBar {}
                // Qt Quick does not paint QTextBlock backgrounds on every renderer.
                // Anchor the inset to the text layout so copying and selection stay native.
                Repeater {
                    model: body.formattedMessageId === card.message.id ? body.codeHeaders : []
                    Rectangle {
                        required property var modelData
                        readonly property bool valid: modelData.lastLine <= body.length
                        readonly property rect last: valid ? body.positionToRectangle(modelData.lastLine) : Qt.rect(0,0,0,0)
                        x: messageViewport.contentX
                        y: valid ? body.positionToRectangle(modelData.position).y : 0
                        width: messageViewport.width
                        height: Math.max(0, last.y + last.height - y + Theme.space1)
                        color: Theme.codeSurface
                        border.color: Theme.userBubbleBorder
                        visible: valid
                    }
                }
                TextArea {
                    id:body;objectName:"messageBody_"+card.message.id
                    property bool formatting:false
                    property real overflowWidth:0
                    readonly property real wrapWidth: bubble.textWidth
                    onWrapWidthChanged: overflowWidth = 0
                    property var codeHeaders: []
                    property string formattedMessageId: ""
                    function expandForOverflow(){if(contentWidth>width+1)overflowWidth=Math.ceil(contentWidth)}
                    function scheduleFormat(){
                        if(card.message.role==="tool"||card.workbench){formatTimer.stop();codeHeaders=[];return}
                        if(card.hostVisible&&!card.collapsed&&!formatTimer.running)formatTimer.start()
                    }
                    // Prose is formatted to the visible width; only code and tables reach past it.
                    function formatDocument(){
                        // A deferred call can run after its window (and App) is gone.
                        if(formatting||typeof App==="undefined"||!card.hostVisible)return
                        if(card.message.role==="tool"||card.workbench){codeHeaders=[];return}
                        formatting=true
                        codeHeaders=App.formatMessage(textDocument,Math.min(wrapWidth, Theme.readingWidth),Theme.space2,Theme.compactHeight,Theme.bodyLeading,wrapWidth,Theme.codeSize,card.player)||[]
                        formattedMessageId = card.message.id
                        formatting=false
                    }
                    // QTextDocument emits textChanged for block-format edits too. Those edits are this
                    // formatter's output, not new Markdown; scheduling them created a perpetual 32 ms loop.
                    onTextChanged:if(!formatting){overflowWidth=0;scheduleFormat()}
                    onWidthChanged:scheduleFormat()
                    onContentWidthChanged:Qt.callLater(expandForOverflow)
                    Component.onCompleted:scheduleFormat()
                    // The item must cover the table so Qt paints columns reached by scrolling.
                    width:Math.max(wrapWidth,overflowWidth)
                    text:card.conversational ? Format.render(card.displayText,card.foldedCode) : card.displayText
                    // Long URLs and paths break where they must instead of widening the message. Table
                    // columns still keep their longest word, so a table too wide for the view scrolls.
                    readOnly:true;selectByMouse:true;wrapMode:TextEdit.Wrap
                    textFormat:card.message.role==="tool"||card.workbench?TextEdit.PlainText:TextEdit.MarkdownText
                    color:card.messageInk;selectionColor:Theme.selectionFill;selectedTextColor:Theme.selectionInk
                    font.pixelSize:Theme.message;font.family:card.message.role==="tool"?Theme.mono:Theme.bodyFont
                    padding:0;background:null
                    palette.link: card.player ? Theme.userLink : Theme.replyLink
                    baseUrl:"file://"+card.directory+"/"
                    onLinkActivated:link=>App.openMessageLink(link,card.directory)
                    TapHandler {
                        acceptedButtons: Qt.RightButton
                        onTapped: point => card.openActions(body.positionAt(point.position.x, point.position.y), body, point.position.x, point.position.y)
                    }
                    Keys.onPressed: event => {
                        if (event.key === Qt.Key_Menu || (event.key === Qt.Key_F10 && (event.modifiers & Qt.ShiftModifier))) {
                            card.openActions(body.cursorPosition, body, body.cursorRectangle.x, body.cursorRectangle.y + body.cursorRectangle.height)
                            event.accepted = true
                        }
                    }
                    CTip { visible: body.hoveredLink.length > 0; text: body.hoveredLink }
                    Timer { id:formatTimer;interval:32;onTriggered:body.formatDocument() }
                }
                Repeater {
                    // A recycled delegate can still hold fence positions from the previous message.
                    model: body.formattedMessageId === card.message.id ? body.codeHeaders : []
                    Rectangle {
                        id:codeHeader
                        readonly property string language: (modelData.language||"").split(/\s+/)[0]
                        readonly property string filename: Format.filename(modelData.language||"",language)
                        readonly property bool folded: !!card.foldedCode[index]
                        function source() { return card.foldedCode[index] || App.messageCodeAt(body.textDocument,modelData.position) }
                        required property var modelData
                        required property int index
                        readonly property bool validPosition: Number.isFinite(Number(modelData.position)) && Number(modelData.position) >= 0 && Number(modelData.position) <= body.length
                        readonly property rect codePosition: validPosition ? body.positionToRectangle(Number(modelData.position)) : Qt.rect(0,0,0,0)
                        readonly property real headerY: codePosition.y - Theme.compactHeight
                        x: messageViewport.contentX
                        y: headerY
                        z: 2
                        width: messageViewport.width
                        height: Theme.compactHeight
                        visible: validPosition && card.codeHeaderVisible(headerY,height)
                        clip: true
                        color: Theme.original ? Theme.selected : Theme.raised
                        border.color: Theme.line
                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: Theme.space2
                            spacing: Theme.space2
                            Text {
                                objectName: "codeFenceLanguage_" + card.message.id + "_" + index
                                Layout.fillWidth: true
                                text: (modelData.language || qsTr("Code")) + (["diff","patch"].includes(codeHeader.language) ? "  "+Format.counts(codeHeader.source()) : "")
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                color: Theme.white
                                font.family: Theme.mono
                                font.pixelSize: Theme.original ? Theme.codeSize : Theme.caption
                            }
                            CButton {
                                quiet:true; onDark:true; implicitWidth:Theme.compactHeight; implicitHeight:Theme.compactHeight
                                iconName:codeHeader.folded?"chevron":"down"
                                help:codeHeader.folded?"Expand code":"Collapse code"
                                onClicked:card.toggleCode(codeHeader.index,codeHeader.source())
                            }
                            CButton {
                                objectName:"openCodeFence_"+card.message.id+"_"+codeHeader.index
                                quiet:true; onDark:true; implicitWidth:Theme.compactHeight; implicitHeight:Theme.compactHeight
                                iconName:"expand"; help:"Open code with wrapping and line numbers"
                                onClicked:viewer.show(codeHeader.source(),codeHeader.language,codeHeader.filename)
                            }
                            CButton {
                                visible:codeHeader.width>Theme.compactPane; quiet:true; onDark:true; implicitHeight:Theme.compactHeight
                                text:"Save"; help:"Save code to a file"
                                onClicked:App.saveTextAs(codeHeader.filename,codeHeader.source())
                            }
                            CButton {
                                quiet:true; onDark:true
                                objectName: "copyCodeFence_" + card.message.id + "_" + index
                                Layout.preferredWidth: codeHeader.width>Theme.compactPane ? Theme.thumbWidth : Theme.compactHeight
                                Layout.preferredHeight: Theme.compactHeight
                                implicitWidth: Theme.compactHeight
                                implicitHeight: Theme.compactHeight
                                text: codeHeader.width>Theme.compactPane ? qsTr("Copy") : ""
                                iconName: "copy"
                                help: qsTr("Copy code block")
                                Accessible.name: help
                                onClicked: App.copy(codeHeader.source())
                            }
                        }
                    }
                }
            }
        }
        Repeater {
            model:card.collapsed?[]:(card.message.sources||[])
            CButton { required property var modelData;Layout.fillWidth:true;alignLeft:true;iconName:"arrow";text:modelData.title;help:modelData.url;Accessible.description:modelData.url;onClicked:if(/^https?:\/\//.test(modelData.url))Qt.openUrlExternally(modelData.url) }
        }
        CButton {
            objectName:"reviewChanges_"+card.message.id;visible:card.message.kind==="changes"&&!!card.message.changeSetId
            text:"Review changes";iconName:"edit";prominent:true;Layout.alignment:Qt.AlignLeft
            onClicked:{App.selectedId=card.message.sessionId;WorkbenchState.openReview(card.message.changeSetId)}
        }
        // Broker-issued artifact references only; a path printed in a reply is never a file card.
        Repeater {
            model:card.collapsed?[]:(card.message.artifacts||[])
            ArtifactCard { required property var modelData;Layout.fillWidth:true;reference:modelData;sessionId:card.message.sessionId }
        }
        // M02: a formatting check the reply missed. The reply's text is never changed.
        Text {
            objectName:"styleNotes";visible:!card.collapsed&&(card.message.styleNotes||[]).length>0;Layout.fillWidth:true
            text:"Formatting check missed: "+(card.message.styleNotes||[]).map(note=>note.label+(note.count>1?" ("+note.count+")":"")).join(" · ")+". The reply is shown as written."
            wrapMode:Text.Wrap;textFormat:Text.PlainText;color:Theme.hint;font.family:Theme.font;font.pixelSize:Theme.caption
        }
    }
    CMenu {
        id:messageMenu
        CMenuItem { text:"Copy selection"; visible:body.selectedText.length>0; onTriggered:App.copy(body.selectedText) }
        CMenuItem { objectName:"copyCodeBlock"; text:"Copy code block"; visible:card.contextCode.length>0; onTriggered:App.copy(card.contextCode) }
        CMenuItem { objectName:"quoteMessage";visible:card.conversational;text:body.selectedText?"Quote selection":"Quote message";onTriggered:card.quoteRequested(body.selectedText||card.displayText) }
        CMenuItem { text:(App.state.bookmarks||[]).some(b=>b.messageId===card.message.id)?"Remove bookmark":"Bookmark";onTriggered:App.rpc("message.bookmark",{sessionId:card.message.sessionId,messageId:card.message.id,bookmarked:!(App.state.bookmarks||[]).some(b=>b.messageId===card.message.id)}) }
        CMenuItem { visible:card.assistantReply;text:"Propose project decision";onTriggered:{card.proposalRequested("decision")} }
        CMenuItem { visible:card.assistantReply;text:"Propose project constraint";onTriggered:{card.proposalRequested("constraint")} }
        CMenuItem { objectName:"proposeTask";visible:card.assistantReply;text:body.selectedText?"Propose selection as a next step":"Propose as a next step";onTriggered:card.taskProposed(body.selectedText) }
        CMenuItem { visible:card.conversational;text:"Branch with reviewed context";onTriggered:card.branchRequested(body.selectedText||card.displayText) }
        CMenuItem { objectName:"saveMessageAs";text:"Save message as…";visible:card.canExport&&card.message.role!=="tool";onTriggered:card.exportRequested() }
    }

    function copyMessage() {
        if (message.truncated) App.copySessionMessage(message.sessionId, message.id, hidesCitations)
        else App.copy(displayText)
    }

}
