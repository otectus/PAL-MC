import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "minecraft"
// Settings › Application: Minecraft tools, appearance, shortcut, sending, provider usage limits, clock, backups and health, and quitting.
ColumnLayout {
    id:application
    Layout.fillWidth:true;spacing:Theme.space4
    CSection {
        title:"Minecraft tools"
        description:"Detect Forge, NeoForge, Fabric, Quilt, resource/data packs, and modpacks, verify mod-to-instance build parity, and resolve resource overrides."
        CCheckBox {
            objectName:"minecraftEnabled"
            text:"Enable Minecraft tools (hide pane and stop worker when off)"
            checked:App.state.settings?.minecraft?.enabled!==false
            enabled:App.connected
            onClicked:App.rpc("settings.update",{minecraft:{enabled:checked}})
        }
        CCheckBox {
            objectName:"minecraftAutoDetect"
            text:"Recognize Minecraft projects by their files"
            checked:App.state.settings?.minecraft?.autoDetect!==false
            enabled:App.connected&&App.state.settings?.minecraft?.enabled!==false
            onClicked:App.rpc("settings.update",{minecraft:{autoDetect:checked}})
        }
        CText { text:"When off, only a project you link a pack to gets Minecraft tools in its conversations.";color:Theme.muted;font.pixelSize:Theme.caption;wrapMode:Text.Wrap;Layout.fillWidth:true }
        MinecraftStorage { objectName:"minecraftStorage";Layout.fillWidth:true;active:App.connected&&App.state.settings?.minecraft?.enabled!==false }
        CText { text:"Turning Minecraft tools off hides the Minecraft pane and status chip, terminates the background worker, and deletes the derived Minecraft index.";color:Theme.muted;font.pixelSize:Theme.secondary;wrapMode:Text.Wrap;Layout.fillWidth:true }
    }
    CSection {
        title:"Interface and startup"
        description:"Adjust window text size, login startup, and distraction controls."
        RowLayout {
            Layout.fillWidth:true
            CText { text:"Interface size";Layout.fillWidth:true }
            CComboBox {
                id:scaleChoice;objectName:"interfaceScale"
                readonly property var choices:[{value:0.9,label:"90%"},{value:1,label:"100%"},{value:1.15,label:"115%"},{value:1.25,label:"125%"},{value:1.5,label:"150%"}]
                model:choices;textRole:"label"
                currentIndex:Math.max(0,choices.findIndex(choice=>Math.abs(choice.value-(App.state.settings?.interfaceScale||1))<0.02))
                enabled:App.connected;Accessible.name:"Interface size"
                onActivated:index=>App.rpc("settings.update",{interfaceScale:choices[index].value})
            }
        }
        CCheckBox { objectName:"autostart";text:"Start PAL for Minecraft when I log in";checked:App.autostartEnabled;onClicked:App.setAutostart(checked) }
        CCheckBox { objectName:"quietMode";text:"Quiet mode (silence notifications and animations)";checked:App.state.settings?.quiet===true;enabled:App.connected;onClicked:App.rpc("settings.update",{quiet:checked}) }
        CCheckBox { objectName:"reducedMotion";text:"Reduce motion";checked:App.state.settings?.reducedMotion===true;enabled:App.connected;onClicked:App.rpc("settings.update",{reducedMotion:checked}) }
    }
    CSection {
        title:"Shortcut"
        description:"Find PAL for Minecraft in your application menu or tray, or bind pal-mc toggle to a key."
        CButton { objectName:"copyShortcut";text:"Copy Hyprland shortcut";help:"Copy a suggested Super+C binding for a Lua configuration";onClicked:App.copy('hl.bind("SUPER + C", hl.dsp.exec_cmd("pal-mc toggle"))') }
    }
    CSection {
        title:"Conversation input"
        description:"Choose which key sends a message. Shift+Enter always adds a new line, in the compact panel and the workspace."
        CComboBox {
            id:sendKeyChoice;objectName:"sendKey";Layout.fillWidth:true
            readonly property var choices:[{value:"enter",label:"Enter sends · Shift+Enter adds a line"},{value:"ctrlEnter",label:"Ctrl+Enter sends · Enter adds a line"},{value:"button",label:"Only the Send button sends · Enter adds a line"}]
            model:choices;textRole:"label"
            currentIndex:Math.max(0,choices.findIndex(choice=>choice.value===(App.state.settings?.sendKey||"enter")))
            enabled:App.connected
            Accessible.name:"Send messages with"
            onActivated:index=>{if(choices[index].value!==(App.state.settings?.sendKey||"enter"))App.rpc("settings.update",{sendKey:choices[index].value})}
        }
    }
    CSection {
        title:"Provider usage limits"
        description:"When Claude Code, Codex or AntiGravity stops a task because a usage limit is reached, PAL keeps the reply so far and continues the same task once the provider says the limit resets, without a message from you."
        CCheckBox {
            objectName:"autoResume";text:"Automatically resume after provider usage limits"
            Accessible.description:"A paused conversation says when it resumes and offers Cancel auto-resume. Turning this off cancels every pending resume."
            checked:App.state.settings?.autoResume!==false
            enabled:App.connected
            onClicked:App.rpc("settings.update",{autoResume:checked})
        }
        CText { text:"A paused conversation shows when it resumes; the time is marked estimated when the provider gave none. Cancel auto-resume keeps a conversation paused, and a message you send replaces the automatic continuation. Turning this off cancels every pending resume; turning it on applies to the next limit.";color:Theme.muted;font.pixelSize:Theme.secondary }
    }
    TimeSettings {}
    CSection {
        title:"Maintenance"
        description:"Back up or restore PAL for Minecraft’s state, or check the application’s health."
        GridLayout {
            Layout.fillWidth:true;columns:width>=Theme.toolbarBreakpoint?2:1;columnSpacing:Theme.space2;rowSpacing:Theme.space2
            CButton { objectName:"openBackup";Layout.fillWidth:true;text:"Backup and restore";onClicked:recovery.open() }
            CButton { objectName:"openHealth";Layout.fillWidth:true;text:"Health and recovery";onClicked:health.open() }
        }
    }
    CSection {
        title:"Quit"
        description:"Closing a panel keeps your sessions running. Quitting can too."
        GridLayout {
            Layout.fillWidth:true;columns:width>=Theme.toolbarBreakpoint?2:1;columnSpacing:Theme.space2;rowSpacing:Theme.space2
            CButton { objectName:"quitKeepSessions";Layout.fillWidth:true;text:"Quit · keep sessions running";onClicked:App.quit(false) }
            CButton { objectName:"stopAndQuit";Layout.fillWidth:true;text:"Stop sessions and quit";danger:true;onClicked:quitConfirm.open() }
        }
    }
    CDialog {
        id:quitConfirm
        CText { text:"Stop sessions and quit?";font.pixelSize:Theme.title;font.weight:Font.DemiBold }
        CText { text:"Any running turns will be interrupted. Their conversation history will stay available.";color:Theme.muted }
        RowLayout {
            Layout.fillWidth:true
            CButton { Layout.fillWidth:true;text:"Cancel";onClicked:quitConfirm.close() }
            CButton { Layout.fillWidth:true;text:"Stop and quit";danger:true;onClicked:App.quit(true) }
        }
    }
    Health { id:health }
    Recovery { id:recovery }
}
