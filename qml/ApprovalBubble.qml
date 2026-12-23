import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
Item {
    id:bubble;objectName:"approvalBubble"
    property var approvals:[]
    property var completions:[]
    property var currentCompletion:null
    // Set by this process's controller the moment a panel shows or hides, ahead of the broker's echo.
    property bool panelOpen:false
    onPanelOpenChanged:syncApprovals()
    readonly property bool needsInput:approvals.length>0
    readonly property bool failedCompletion:!needsInput&&currentCompletion!==null&&currentCompletion.kind==="failed"
    readonly property color accent:needsInput?Theme.amber:failedCompletion?Theme.dangerBorder:Theme.success
    function resetScroll() { Qt.callLater(function(){if(viewport.contentItem)viewport.contentItem.contentY=0}) }
    onCurrentCompletionChanged:if(!needsInput)resetScroll()
    onNeedsInputChanged:{resetScroll();if(!needsInput&&!reading.hovered)syncApprovals()}
    HoverHandler {
        id:reading
        // Pointing at the bubble is the deliberate act that lets it take the keyboard.
        onHoveredChanged:{App.setBubbleFocusable(hovered);if(!hovered)bubble.syncApprovals()}
    }
    function syncApprovals() {
        const next=panelOpen?[]:(App.state.approvals||[])
        if(JSON.stringify(next)!==JSON.stringify(approvals))approvals=next
        const finished=(App.state.completions||[]).filter(completion=>!completion.companion)
        if(JSON.stringify(finished)!==JSON.stringify(completions))completions=finished
        const first=finished.length?finished[0]:null
        if(JSON.stringify(first)!==JSON.stringify(currentCompletion))currentCompletion=first
    }
    Component.onCompleted: syncApprovals()
    Connections { target:App; function onStateChanged(){bubble.syncApprovals()} }
    implicitWidth:Theme.compactPane
    implicitHeight:Math.min(Theme.bubbleHeight,body.implicitHeight+Theme.space6)
    CFrame {
        anchors.fill:parent;anchors.leftMargin:Theme.space2;anchors.rightMargin:Theme.space2
        color:bubble.failedCompletion?Theme.dangerSurface:Theme.surface;border.color:bubble.accent;radius:Theme.radiusCard
        ScrollView {
            id:viewport;anchors.fill:parent;anchors.margins:Theme.space3;clip:true
            contentWidth:availableWidth;contentHeight:body.implicitHeight
            rightPadding:body.implicitHeight>Theme.bubbleHeight-Theme.space6?Theme.minimumTarget:0
            ScrollBar.horizontal.policy:ScrollBar.AlwaysOff;ScrollBar.vertical:CScrollBar{}
            ColumnLayout {
                id:body;width:viewport.availableWidth;spacing:Theme.space2
                CText {
                    objectName:"bubbleHeading"
                    text:bubble.needsInput?"Input needed"+(bubble.approvals.length>1?" · "+bubble.approvals.length:"")
                        :bubble.failedCompletion?"Turn failed"+(bubble.completions.length>1?" · "+bubble.completions.length+" unread":"")
                        :"Run complete"+(bubble.completions.length>1?" · "+bubble.completions.length+" unread":"")
                    font.pixelSize:Theme.section;font.weight:Font.DemiBold;color:bubble.failedCompletion?Theme.danger:Theme.text;Accessible.role:Accessible.Heading
                }
                Repeater {
                    model:bubble.approvals
                    // The card itself identifies its requester on every surface.
                    ApprovalCard { required property var modelData;Layout.fillWidth:true;approval:modelData }
                }
                Loader {
                    Layout.fillWidth:true
                    active:!bubble.needsInput&&bubble.currentCompletion!==null
                    visible:active
                    sourceComponent:CompletionCard { completion:bubble.currentCompletion||({}) }
                }
                CText { visible:!App.connected;text:"Reconnecting…";color:Theme.muted;font.pixelSize:Theme.caption }
            }
        }
    }
}
