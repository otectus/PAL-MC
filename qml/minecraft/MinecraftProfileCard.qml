import QtQuick
import QtQuick.Layouts
import ".."

// The user's own modding profile. Only the fields that were edited are sent, together with the version they were
// edited from, so a change made elsewhere is never undone and a file PAL cannot read is never overwritten unasked.
CSection {
    id: card
    objectName: "mcProfileCard"
    property var client: null
    property var state: null
    property var edits: ({})
    property string problem: ""
    property string info: ""
    property bool busy: false
    property string recovery: "previous"
    property bool asked: false
    readonly property bool dirty: Object.keys(edits).length > 0
    readonly property var loaders: ["", "forge", "neoforge", "fabric", "quilt"]
    title: qsTr("Modding profile")
    description: qsTr("Usual versions and names PAL falls back to when a project does not say. Everything here stays on this computer.")
    expanded: false
    onExpandedChanged: if (expanded && !asked) load()
    onClientChanged: { asked = false; if (expanded) load() }

    function load() {
        if (!client) return
        asked = true; busy = true; problem = ""
        client.call("mc.profile.get", {}, value => {
            card.busy = false
            if (!value || value.error) { card.state = null; card.problem = String(value?.error?.message || value?.error || ""); return }
            card.state = value; card.edits = ({}); card.recovery = value.previousAvailable ? "previous" : "replace"
        })
    }
    function saved(key) {
        const value = card.state?.profile?.[key]
        if (key === "aliases") return Object.keys(value || {}).map(name => name + " = " + value[name]).join("\n")
        if (key === "firstPartyAuthors") return (value || []).join(", ")
        if (key === "thirdPartyReadOnlyGuard") return value !== false
        return value || ""
    }
    function shown(key) { return edits[key] === undefined ? saved(key) : edits[key] }
    function edit(key, value) { const next = Object.assign({}, edits); if (value === saved(key)) delete next[key]; else next[key] = value; edits = next; info = "" }
    function stored(key, value) {
        if (key === "thirdPartyReadOnlyGuard") return value
        const text = String(value).trim()
        if (key === "firstPartyAuthors") return text.split(",").map(name => name.trim()).filter(Boolean)
        if (key !== "aliases") return text
        const out = {}
        for (const line of text.split("\n")) { const at = line.indexOf("="), name = line.slice(0, at).trim(), id = line.slice(at + 1).trim(); if (at > 0 && name && id) out[name] = id }
        return out
    }
    function save() {
        const set = {}, clear = []
        for (const key in edits) { const value = stored(key, edits[key]); if (value === "" || typeof value === "object" && !Object.keys(value).length) clear.push(key); else set[key] = value }
        const params = { set: set, clear: clear, expectedRevision: state.revision }
        if (state.unreadable) params.recover = recovery
        busy = true; problem = ""; info = ""
        client.call("mc.profile.patch", params, value => {
            card.busy = false
            // The edits stay on screen: a conflict or a refused value is not a reason to type them again.
            if (!value || value.error) { card.problem = String(value?.error?.message || value?.error || ""); return }
            card.info = qsTr("Saved"); card.load()
        })
    }
    /** What a field does today, so a note is never mistaken for a setting. */
    function caption(key, name) { return name + (state?.effects?.[key] === "note" ? " " + qsTr("(your note)") : "") }

    CText { visible: !!card.problem; objectName: "mcProfileProblem"; text: card.problem; color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
    CText { visible: !!card.info; objectName: "mcProfileInfo"; text: card.info; color: Theme.success; font.pixelSize: Theme.caption }
    CButton { visible: !card.state && !card.busy || !!card.problem; objectName: "mcProfileReload"; text: qsTr("Load again"); quiet: true; implicitHeight: Theme.compactHeight; enabled: !card.busy; onClicked: card.load() }
    CText { visible: !!card.state?.warning; objectName: "mcProfileWarning"; text: card.state?.warning || ""; color: Theme.amber; font.pixelSize: Theme.caption }
    ColumnLayout {
        visible: !!card.state
        Layout.fillWidth: true
        spacing: Theme.space1
        CComboBox {
            visible: !!card.state?.unreadable
            objectName: "mcProfileRecovery"
            readonly property var options: (card.state?.previousAvailable ? ["previous"] : []).concat(["replace"])
            Layout.fillWidth: true
            model: options.map(value => value === "previous" ? qsTr("Start from the last good profile") : qsTr("Start an empty profile"))
            Accessible.name: qsTr("How to recover the profile")
            onActivated: index => card.recovery = options[index]
        }
        Repeater {
            model: [
                { key: "label", name: qsTr("Name") }, { key: "defaultMcVersion", name: qsTr("Minecraft version you usually port to"), hint: "1.21.1" },
                { key: "defaultPackRoot", name: qsTr("Folder of your usual pack") }, { key: "firstPartyAuthors", name: qsTr("Your author names"), hint: qsTr("Separate several with commas") }
            ]
            ColumnLayout {
                id: row
                required property var modelData
                Layout.fillWidth: true
                spacing: 0
                CText { text: card.caption(row.modelData.key, row.modelData.name); color: Theme.muted; font.pixelSize: Theme.caption }
                CField {
                    objectName: "mcProfile_" + row.modelData.key
                    Layout.fillWidth: true
                    text: String(card.shown(row.modelData.key)); placeholderText: row.modelData.hint || ""
                    Accessible.name: row.modelData.name
                    onTextEdited: card.edit(row.modelData.key, text)
                }
            }
        }
        CText { text: card.caption("defaultLoader", qsTr("Loader you usually use")); color: Theme.muted; font.pixelSize: Theme.caption }
        CComboBox {
            objectName: "mcProfile_defaultLoader"
            Layout.fillWidth: true
            model: card.loaders.map(value => value || qsTr("Not set"))
            currentIndex: Math.max(0, card.loaders.indexOf(card.shown("defaultLoader")))
            Accessible.name: qsTr("Loader you usually use")
            onActivated: index => card.edit("defaultLoader", card.loaders[index])
        }
        CText { text: card.caption("aliases", qsTr("Short names for mods, one per line as name = mod ID")); color: Theme.muted; font.pixelSize: Theme.caption }
        CTextArea { objectName: "mcProfile_aliases"; Layout.fillWidth: true; text: card.shown("aliases"); Accessible.name: qsTr("Short names for mods"); onTextChanged: if (activeFocus) card.edit("aliases", text) }
        CText { text: card.caption("notes", qsTr("Notes")); color: Theme.muted; font.pixelSize: Theme.caption }
        CTextArea { objectName: "mcProfile_notes"; Layout.fillWidth: true; text: card.shown("notes"); Accessible.name: qsTr("Notes"); onTextChanged: if (activeFocus) card.edit("notes", text) }
        CCheckBox { objectName: "mcProfile_guard"; text: qsTr("Never change JARs of other authors"); checked: card.shown("thirdPartyReadOnlyGuard"); onClicked: card.edit("thirdPartyReadOnlyGuard", checked) }
        RowLayout {
            spacing: Theme.space2
            CButton { objectName: "mcProfileSave"; text: qsTr("Save profile"); prominent: true; implicitHeight: Theme.compactHeight; enabled: !card.busy && (card.dirty || !!card.state?.unreadable); onClicked: card.save() }
            CButton { visible: card.dirty; text: qsTr("Discard"); quiet: true; implicitHeight: Theme.compactHeight; enabled: !card.busy; onClicked: card.edits = ({}) }
        }
    }
}
