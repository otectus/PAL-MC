import QtQuick
import QtQuick.Layouts
import ".."

// What a project is called on each mod site, how its dependencies are called there, and the keys. IDs are only
// used after the user saves them here; one found in the project is offered, never taken.
ColumnLayout {
    id: setup
    property var client: null
    property string cwd: ""
    property var project: ({})
    property var keys: []
    /** Mods the built files relate to, without the game and its loader. */
    property var mods: []
    property var suggestions: []
    property bool busy: false
    property string problem: ""
    property string info: ""
    /** Edited values by field: `modrinth`, `maven`, or `mod<newline>provider` for one dependency. */
    property var edits: ({})
    property bool dirty: Object.keys(edits).length > 0
    signal changed(var state)
    readonly property var sites: [{ id: "modrinth", name: "Modrinth", hint: qsTr("8 letters and digits") }, { id: "curseforge", name: "CurseForge", hint: qsTr("a number") }, { id: "github", name: "GitHub", hint: qsTr("owner/repository") }]
    spacing: Theme.space1
    onCwdChanged: { edits = ({}); problem = ""; info = "" }

    function saved(key) { const at = key.indexOf("\n"); return at < 0 ? key === "maven" ? (project.maven || []).join(" ") : project[key] || "" : project.dependencies?.[key.slice(0, at)]?.[key.slice(at + 1)] || "" }
    function shown(key) { return edits[key] === undefined ? saved(key) : edits[key] }
    function edit(key, value) { const next = Object.assign({}, edits); if (value === saved(key)) delete next[key]; else next[key] = value; edits = next; info = "" }
    function wanted() {
        const value = { dependencies: {} }
        for (const site of sites) value[site.id] = shown(site.id)
        value.maven = shown("maven").trim().split(/\s+/).filter(Boolean)
        // A mod that is not in this build keeps what was saved for it.
        for (const mod in project.dependencies || {}) value.dependencies[mod] = Object.assign({}, project.dependencies[mod])
        for (const key in edits) { const at = key.indexOf("\n"); if (at < 0) continue; const mod = key.slice(0, at); value.dependencies[mod] = Object.assign({}, value.dependencies[mod]); value.dependencies[mod][key.slice(at + 1)] = edits[key] }
        return value
    }
    function save() {
        busy = true; problem = ""; info = ""
        client.call("mc.release.setProject", { cwd: cwd, project: wanted() }, value => {
            busy = false; if (value.error) { problem = String(value.error.message || value.error); return }
            edits = ({}); info = qsTr("Saved on this computer."); setup.changed(value)
        })
    }
    function saveKey(purpose, key) {
        problem = ""; info = ""
        client.call("mc.release.saveKey", { purpose: purpose, key: key }, value => { if (value.error) { problem = String(value.error.message || value.error); return } keys = value; info = key ? qsTr("Key saved.") : qsTr("Key removed.") })
    }

    Repeater {
        model: setup.sites
        ColumnLayout {
            id: site
            required property var modelData
            readonly property var offers: setup.suggestions.filter(item => item.provider === modelData.id && item.id !== setup.shown(modelData.id))
            Layout.fillWidth: true
            spacing: 0
            CText { text: qsTr("%1 project ID (%2)").arg(site.modelData.name).arg(site.modelData.hint); color: Theme.muted; font.pixelSize: Theme.caption }
            CField { objectName: "mcReleaseProject_" + site.modelData.id; Layout.fillWidth: true; saved: setup.shown(site.modelData.id); Accessible.name: qsTr("%1 project ID").arg(site.modelData.name); onTextEdited: setup.edit(site.modelData.id, text.trim()) }
            Repeater {
                model: site.offers.slice(0, 3)
                CButton { required property var modelData; required property int index; objectName: "mcReleaseOffer_" + site.modelData.id + "_" + index; text: qsTr("Use %1, found in %2").arg(modelData.id).arg(modelData.source); quiet: true; implicitHeight: Theme.compactHeight; onClicked: setup.edit(site.modelData.id, modelData.id) }
            }
        }
    }
    CText { visible: setup.mods.length > 0; text: qsTr("Projects of the mods this one relates to. PAL does not look them up by name. Enter “omit” to leave one out on purpose."); color: Theme.muted; font.pixelSize: Theme.caption }
    Repeater {
        model: setup.mods
        ColumnLayout {
            id: mod
            required property var modelData
            Layout.fillWidth: true
            spacing: 0
            CText { text: mod.modelData.modId + " · " + mod.modelData.relation; color: Theme.text; font.pixelSize: Theme.secondary }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space1
                Repeater {
                    model: setup.sites.slice(0, 2)
                    CField { required property var modelData; readonly property string key: mod.modelData.modId + "\n" + modelData.id; objectName: "mcReleaseMod_" + mod.modelData.modId + "_" + modelData.id; Layout.fillWidth: true; Layout.preferredWidth: 1; saved: setup.shown(key); placeholderText: modelData.name; Accessible.name: qsTr("%1 project of %2").arg(modelData.name).arg(mod.modelData.modId); onTextEdited: setup.edit(key, text.trim()) }
                }
            }
        }
    }
    CText { text: qsTr("Other Maven repositories to look versions up in"); color: Theme.muted; font.pixelSize: Theme.caption }
    CField { objectName: "mcReleaseMaven"; Layout.fillWidth: true; saved: setup.shown("maven"); placeholderText: "https://maven.example.org/releases"; Accessible.name: qsTr("Maven repositories"); onTextEdited: setup.edit("maven", text) }
    CButton { objectName: "mcReleaseSaveProject"; text: qsTr("Save project"); prominent: setup.dirty; implicitHeight: Theme.compactHeight; enabled: setup.dirty && !setup.busy && !!setup.client; onClicked: setup.save() }
    CText { text: qsTr("Keys. Each is kept with PAL’s other credentials and sent only to the address shown."); color: Theme.muted; font.pixelSize: Theme.caption }
    Repeater {
        model: setup.keys
        ColumnLayout {
            id: row
            required property var modelData
            Layout.fillWidth: true
            spacing: 0
            CText { text: modelData.name + " · " + modelData.origin.replace("https://", "") + " · " + (modelData.saved ? qsTr("saved") : qsTr("no key")) + " · " + modelData.use; color: row.modelData.saved ? Theme.text : Theme.muted; font.pixelSize: Theme.caption; readonly property var modelData: row.modelData }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space1
                CField { id: secret; objectName: "mcReleaseKey_" + row.modelData.purpose; Layout.fillWidth: true; echoMode: TextInput.Password; maximumLength: 8192; Accessible.name: qsTr("%1 key").arg(row.modelData.name); Accessible.description: Accessible.name }
                CButton { objectName: "mcReleaseSaveKey_" + row.modelData.purpose; text: qsTr("Save key"); quiet: true; implicitHeight: Theme.compactHeight; enabled: secret.text.trim().length > 0; onClicked: { const key = secret.text.trim(); secret.clear(); setup.saveKey(row.modelData.purpose, key) } }
                CButton { objectName: "mcReleaseRemoveKey_" + row.modelData.purpose; visible: row.modelData.saved; text: qsTr("Remove"); danger: true; quiet: true; implicitHeight: Theme.compactHeight; onClicked: setup.saveKey(row.modelData.purpose, "") }
            }
        }
    }
    CText { visible: !!setup.problem; objectName: "mcReleaseSetupProblem"; text: setup.problem; color: Theme.danger; font.pixelSize: Theme.caption; Accessible.role: Accessible.AlertMessage }
    CText { visible: !!setup.info; text: setup.info; color: Theme.success; font.pixelSize: Theme.caption }
}
