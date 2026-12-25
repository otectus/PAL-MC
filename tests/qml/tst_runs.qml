import QtQuick
import QtTest
import "../../qml"

// What a command changed is said only as far as PAL could compare its folder: PAL-060.
Item {
    width: 500; height: 700
    QtObject { id: rpc; property bool connected: true; function request(method, params, done) { if (done) done(null, []) } }
    RunsPane { id: runs; anchors.fill: parent; rpcEndpoint: rpc; sessionId: "session" }
    TestCase {
        name: "RunChanges"; when: windowShown
        function test_changes_data() { return [
            { tag: "counted", details: { changedFiles: ["a", "b", "c"], changesOmitted: 0, changeCounts: { created: 1, modified: 1, deleted: 1 }, changeCoverage: "complete", changeNote: "" }, says: "Files: 1 created, 1 changed, 1 deleted" },
            { tag: "nothing", details: { changedFiles: [], changeCounts: { created: 0, modified: 0, deleted: 0 }, changeCoverage: "complete", changeNote: "" }, says: "No changed files found" },
            { tag: "unknown", details: { changedFiles: [], changeCoverage: "none", changeNote: "The folder is too large to compare." }, says: "Changes unknown · The folder is too large to compare." },
            { tag: "older record", details: { changedFiles: ["a"] }, says: "1 changed file" },
            { tag: "no command", details: {}, says: "" }
        ] }
        function test_changes(data) { compare(runs.changesText(data.details), data.says) }
        function test_partSaysSo() { const text = runs.changesText({ changedFiles: ["a", "b"], changesOmitted: 8, changesUnverified: ["b"], changeCounts: { created: 10, modified: 0, deleted: 0 }, changeCoverage: "partial", changeNote: "2 folders could not be read." }); verify(/^Files: 10 created \(1 /.test(text), text); verify(text.endsWith(" · 2 folders could not be read."), text) }
    }
}
