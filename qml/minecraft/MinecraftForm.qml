import QtQuick
import QtQuick.Layouts
import ".."

// The inputs of one analysis, built from the schema the broker checks them with, so both always agree.
ColumnLayout {
    id: form
    property var schema: ({})
    property var links: []
    property string selectedLinkId: ""
    property var values: ({})
    readonly property var names: Object.keys(schema?.properties || {}).filter(name => name !== "verbose" && !structured(schema.properties[name]))
    readonly property var needed: schema?.required || []
    /** Required inputs that are still empty. */
    readonly property var missing: needed.filter(name => { const value = arguments_()[name]; return value === undefined || value === "" })
    spacing: Theme.space1
    onSchemaChanged: values = ({})

    function set(name, value) { const next = Object.assign({}, values); if (value === "" || value === undefined || value === null) delete next[name]; else next[name] = value; values = next }
    function title(name) { const text = name.replace(/([A-Z])/g, " $1").replace(/ Id$/, " ID").toLowerCase(); return text.charAt(0).toUpperCase() + text.slice(1) }
    /** Inputs made of records, such as proposed files, come from a conversation and have no field here. */
    function structured(spec) { return spec.type === "object" || spec.type === "array" && spec.items?.type === "object" }
    function isLink(name) { return /linkId$/i.test(name) }
    function kind(spec) { return spec.enum ? "enum" : spec.type === "boolean" ? "boolean" : spec.type === "array" ? "list" : spec.type === "integer" || spec.type === "number" ? "number" : "text" }
    function arguments_() {
        const out = {}
        for (const name of names) {
            // The schema may already be the next one while the names still belong to the last.
            const spec = schema?.properties?.[name], value = values[name]; if (!spec) continue
            if (isLink(name)) { const id = value === undefined ? (name === "linkId" ? selectedLinkId : "") : value; if (id && id !== "-") out[name] = id }
            else if (value === undefined) { if (needed.indexOf(name) >= 0 && spec.enum) out[name] = spec.enum[0] }
            else if (kind(spec) === "list") { const items = String(value).split(/[,\n]/).map(item => item.trim()).filter(Boolean); if (items.length) out[name] = items }
            else if (kind(spec) === "number") { const number = Number(value); if (!isNaN(number)) out[name] = number }
            else out[name] = value
        }
        return out
    }

    /** The control of one input, for moving the keyboard to it. */
    function fieldFor(name) { return rows.itemAt(names.indexOf(name))?.field || null }

    Repeater {
        id: rows
        model: form.names
        ColumnLayout {
            id: row
            required property string modelData
            readonly property var spec: form.schema?.properties?.[modelData] || ({})
            readonly property string kind: form.isLink(modelData) ? "link" : form.kind(spec)
            readonly property Item field: holder.item
            readonly property bool required_: form.needed.indexOf(modelData) >= 0
            Layout.fillWidth: true
            spacing: 0
            CText { visible: row.kind !== "boolean"; text: form.title(row.modelData) + (row.required_ ? "" : " " + qsTr("(optional)")); color: Theme.muted; font.pixelSize: Theme.caption }
            Loader {
                id: holder
                Layout.fillWidth: true
                sourceComponent: row.kind === "enum" ? choice : row.kind === "link" ? link : row.kind === "boolean" ? flag : text
                Component {
                    id: choice
                    CComboBox {
                        objectName: "mcArg_" + row.modelData
                        readonly property var options: (row.required_ ? [] : [""]).concat(row.spec.enum || [])
                        model: options.map(value => value === "" ? qsTr("Automatic") : String(value).replace(/_/g, " "))
                        Accessible.name: form.title(row.modelData); Accessible.description: row.spec.description || ""
                        onActivated: index => form.set(row.modelData, options[index])
                    }
                }
                Component {
                    id: link
                    CComboBox {
                        objectName: "mcArg_" + row.modelData
                        readonly property var options: [{ id: "-", label: qsTr("Not used") }].concat(form.links.filter(l => l.status === "available"))
                        model: options.map(l => l.label || l.targetPath)
                        currentIndex: Math.max(0, options.findIndex(l => l.id === (form.values[row.modelData] || (row.modelData === "linkId" ? form.selectedLinkId : ""))))
                        Accessible.name: form.title(row.modelData); Accessible.description: row.spec.description || ""
                        onActivated: index => form.set(row.modelData, options[index].id)
                    }
                }
                Component {
                    id: flag
                    CCheckBox { objectName: "mcArg_" + row.modelData; text: form.title(row.modelData); Accessible.description: row.spec.description || ""; onClicked: form.set(row.modelData, checked ? true : undefined) }
                }
                Component {
                    id: text
                    CField {
                        objectName: "mcArg_" + row.modelData
                        placeholderText: row.kind === "list" ? qsTr("Separate several with commas") : ""
                        Accessible.name: form.title(row.modelData); Accessible.description: row.spec.description || ""
                        onTextChanged: form.set(row.modelData, text.trim())
                    }
                }
            }
            CText { visible: !!row.spec.description && row.kind !== "link"; text: row.spec.description || ""; color: Theme.muted; font.pixelSize: Theme.caption }
        }
    }
}
