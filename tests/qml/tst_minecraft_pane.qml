import QtQuick
import QtQuick.Controls
import QtTest
import "../../qml" as PAL
import "../../qml/minecraft" as MC

Item {
    id: scene
    width: 720; height: 800; visible: true

    QtObject {
        id: mockApp
        property var state: ({ settings: { minecraft: { enabled: true } } })
        property var session: ({ id: "s1", cwd: "/tmp/mock-mod", provider: "ollama", model: "qwen3:8b" })
        function chooseFolder() { return "/tmp/mock-pack" }
        function chooseFile() { return "/tmp/mock-pack.mrpack" }
    }

    QtObject {
        id: mockRpc
        property int nextId: 1
        property var calls: []
        /** Replies held back by a test, so it decides their order. */
        property bool hold: false
        property var held: []
        property int revision: 1
        property var policy: ({ remote: true, cloud: false })
        property var defaults: ({ remote: true, cloud: true })
        property bool attachProblem: false
        property bool twoLinks: false
        property string selected: "link-1"
        property string verdict: "same_name_sha_mismatch"
        property var profileState: ({ profile: { schema: 1, label: "Mine", conventions: ["kept"] } })
        property string profileRevision: "r1"
        signal result(int id, var value)

        property bool building: false
        property bool cleared: false
        property int asked: 0
        property bool questions: false
        property var releaseProject: ({})
        property var releaseSent: []
        function releaseState() { return { project: releaseProject, keys: [{ purpose: "modrinth", name: "Modrinth", origin: "https://api.modrinth.com", saved: false, use: "creates versions" }], remote: [], published: releaseSent } }
        function releaseEdition(module, loader, changelog, file) { return { module: module, loader: loader, loaders: [loader], mcVersion: "1.20.1", modIds: ["example"], displayName: "Example", version: "1.1.0", dependencies: [{ modId: "minecraft", relation: "required" }, { modId: "geckolib", relation: "required" }], changelog: changelog ? { from: "CHANGELOG.md:3", text: changelog } : null, draft: "Draft of " + loader, file: file ? { name: file } : null } }
        function run() { return { id: "run-1", state: "passed", created: 1700000000000, summary: ":build passed.", plan: { tasks: [":build"] }, artifacts: [{ fileName: "a.jar", sha256: "c".repeat(64), kept: true, auxiliary: false }], changed: [{ path: "src/generated/a.json", change: "added" }], diagnostics: [], tests: null } }
        function named(method) { return calls.filter(call => call.method === method) }
        function link(id, label) {
            return { id: id, sourceCwd: "/tmp/mock-mod", targetPath: "/tmp/" + id, dev: "1", ino: "2", access: "read_only", policy: policy, targetKind: "modpack_instance", label: label, created: 1, updated: 1, status: "available", revision: revision, selected: selected === id }
        }
        function artifact(name, hash) { return { path: "/tmp/" + name, fileName: name, size: 100, mtimeMs: 1, sha256: hash + "0".repeat(56), modIds: ["runicclasses"], version: "0.2.0", loader: "forge" } }
        function answer(method, params) {
            if (method === "mc.detect") return { schema: 1, rootPath: params.path, kind: "mod_repo", loader: "forge", loaderVersion: "47.3.0", mcVersion: "1.20.1", modId: "runicclasses", modIds: ["runicclasses"], displayName: "Runic Classes", version: "0.2.0", packFormat: 15, javaVersion: 17, subprojects: [], markers: ["META-INF/mods.toml"], confidence: "verified", notes: [] }
            if (method === "mc.link.list") return twoLinks ? [link("link-1", "Mock Pack"), link("link-2", "Second Pack")] : [link("link-1", "Mock Pack")]
            if (method === "mc.link.add") return link("link-1", "Mock Pack")
            if (method === "mc.link.select") { selected = params.id; return link(params.id, "Pack") }
            if (method === "mc.link.setPolicy") { policy = params.policy; revision++; return link(params.id, "Mock Pack") }
            if (method === "mc.link.checkRuns") return []
            if (method === "mc.status") return { cachedJars: cleared ? 0 : 424, indexBytes: cleared ? 4096 : 5242880, builds: { receipts: 2, bytes: 1610612736 }, cleanup: { pending: 0, problem: "" } }
            if (method === "mc.invalidate") { cleared = true; return {} }
            if (method === "mc.link.defaults") return { policy: defaults, choice: "hosted", phones: "Phones are separate.", choices: [
                { id: "local", label: "This computer only", policy: { remote: false, cloud: false }, note: "Local note" }, { id: "server", label: "Also your own server", policy: { remote: true, cloud: false }, note: "Server note" }, { id: "hosted", label: "Also hosted services", policy: { remote: true, cloud: true }, note: "Hosted note" }] }
            if (method === "mc.catalog") return (questions ? [{ name: "mc_ask_installed", title: "Is my fix installed?", description: "", core: false, group: "Questions", input: { type: "object", required: ["modId"], properties: { linkId: { type: "string" }, modId: { type: "string" } } } }] : []).concat([
                { name: "mc_check_parity", title: "Compare", description: "", core: true, group: "Inspect", input: { type: "object", properties: {} } },
                { name: "mc_example", title: "Example", description: "An analysis", core: false, group: "Port", input: { type: "object", required: ["mode"], properties: { linkId: { type: "string" }, mode: { enum: ["quick", "deep"] }, note: { type: "string" }, ids: { type: "array", items: { type: "string" } }, verbose: { type: "boolean" } } } },
                { name: "mc_triage_run", title: "Find why a run failed", description: "", core: false, group: "Diagnosis", input: { type: "object", properties: { linkId: { type: "string" }, file: { type: "string" } } } }])
            if (method === "mc.evidence.attach") return { ref: { kind: "mc_evidence", id: "00000000-0000-4000-8000-000000000001", label: "Parity: same name sha mismatch" }, summary: "s", problem: attachProblem ? "it may only be processed on this computer" : "" }
            if (method === "mc.profile.get") return Object.assign({ path: "/state/minecraft-profile.json", revision: profileRevision, effects: { label: "note", defaultMcVersion: "used", aliases: "used" } }, profileState)
            if (method === "mc.profile.patch") {
                if (params.expectedRevision !== profileRevision) return { error: { message: "The Minecraft profile changed on another device." } }
                const next = Object.assign({}, profileState.profile || {}, params.set); for (const key of params.clear) delete next[key]
                profileState = { profile: next }; profileRevision += "x"; return { profile: next }
            }
            if (method === "mc.build.preview") return params.tasks[0] === ":bad" ? { error: { message: "This needs Java 25" } } : { digest: "d-" + params.tasks.join("+") + params.network, tasks: params.tasks, review: "Command: gradle " + params.tasks.join(" ") }
            if (method === "mc.build.start") { building = true; return { operationId: "op-1" } }
            if (method === "operations.cancel") { building = false; return {} }
            if (method === "workspace.roots") return { roots: [{ id: "r-mod", path: "/tmp/mock-mod", policy: { write: true } }, { id: "r-pack", path: "/tmp/test-pack", policy: { write: true } }, { id: "r-ro", path: "/tmp/other", policy: { write: false } }] }
            if (method === "mc.build.list") return { active: building ? [{ operationId: "op-1", sessionId: "s1", state: "running", tasks: [":build"], last: "> Task :compileJava" }] : [], runs: [run()], usage: { bytes: 5242880, receipts: 1 } }
            if (method === "mc.build.get") return Object.assign(run(), { output: "BUILD SUCCESSFUL", stale: true })
            if (method === "mc.build.propose") return { set: { id: "set-1" }, left: [] }
            if (method === "mc.run" && params.name === "mc_gradle_plan") return { tables: [{ id: "tasks", rows: [[":build", "build", "likely", "", "", ""], [":runClient", "client", "declared", "", "", "needs a display"], [":test", "test", "likely", "", "", ""]] }] }
            if (method === "mc.release.state") return releaseState()
            if (method === "mc.release.disclosure") return releaseProject.modrinth ? [{ provider: "modrinth", name: "Modrinth", host: "api.modrinth.com", sends: "project " + releaseProject.modrinth, key: true, needsKey: false }] : []
            if (method === "mc.release.notes") return { text: params.module === ":neo" ? "Kept notes" : null }
            if (method === "mc.release.saveNotes") return { text: params.text }
            if (method === "mc.release.setProject") { releaseProject = params.project; return releaseState() }
            if (method === "mc.release.saveKey") return [{ purpose: params.purpose, name: "Modrinth", origin: "https://api.modrinth.com", saved: !!params.key, use: "creates versions" }]
            if (method === "mc.release.fetch") return Object.assign({ results: [{ provider: "modrinth", ok: true, count: 2 }, { provider: "curseforge", ok: false, message: "No key for CurseForge is saved." }] }, releaseState())
            if (method === "mc.release.preview") return params.request.module === ":neo" ? { ready: false, blockers: ["There is no file"] } : { ready: true, digest: "rd-" + params.request.draft, review: "Publish to Modrinth, project AbCdEf12" }
            if (method === "mc.release.publish") { releaseSent = [{ operationId: "rel-1", provider: "modrinth", version: "1.1.0", at: 1700000000000, state: "unknown", note: "The request was being sent.", url: "", active: true }]; return { operationId: "rel-1" } }
            if (method === "mc.release.reconcile") { releaseSent = [Object.assign({}, releaseSent[0], { state: "published", note: "Found by the file’s hash." })]; return releaseSent[0] }
            if (method === "operations.get") return { state: releaseSent.length ? "unknown" : "failed", error: { message: "Refused. Nothing was published." } }
            if (method === "mc.run" && params.name === "mc_release_review") return { schema: 1, reportId: "mcr-9", operation: params.name, verdict: "open_questions", confidence: "partial", summary: "forge 1.1.0", targets: [], findings: [], tables: [], coverage: {}, limitations: [], nextChecks: [], omissions: [],
                data: { suggestions: [{ provider: "modrinth", id: "AbCdEf12", source: "gradle.properties:4" }], editions: [releaseEdition(":", "forge", "From the changelog", "a.jar"), releaseEdition(":neo", "neoforge", "", "")] } }
            if (method === "mc.report") return { schema: 1, reportId: params.reportId, operation: "mc_check_parity", verdict: "exact_match", summary: "Same file", checks: { installedMatchesBuild: { result: "yes", reason: "Equal hashes" } }, notes: ["A note"] }
            if (method === "mc.source") return params.path === "gone.txt" ? { error: { message: "gone.txt does not exist" } } : { target: "Mock Pack", path: params.path, member: "", from: 2, line: 3, lines: ["two", "three"], more: true, note: "", file: "/tmp/link-1/" + params.path, archive: false, opens: true }
            if (method === "mc.run" && params.name === "mc_ask_installed") return { schema: 1, reportId: "mcr-" + asked, checkedAt: 1700000000000 + asked, operation: params.name, verdict: asked++ ? "installed_and_loaded" : "no", confidence: "verified", summary: "s" + asked, targets: [], tables: [], limitations: [], next: [], omissions: [],
                findings: (asked === 1 ? ["f1", "f2"] : ["f2", "f3"]).map(id => ({ rule: "r", severity: "info", confidence: "verified", title: "Finding " + id, fingerprint: id, evidence: [{ target: "Mock Pack", path: "a.json", line: 3 }, { path: "gone.txt" }] })),
                data: { steps: [{ tool: "mc_check_parity", title: "Compare", verdict: "exact_match", summary: "", reportId: "mcr-step" }] } }
            if (method === "mc.pin") return { fingerprint: params.fingerprint, pinned: params.pinned }
            if (method === "mc.page") return { items: ["second", "third"], total: 3 }
            if (method === "mc.run" && params.name === "mc_check_parity") return {
                schema: 1, modRoot: "/tmp/mock-mod", packRoot: "/tmp/link-1", modId: "runicclasses", verdict: verdict, summary: "SHA-256 differs for runicclasses-0.2.0.jar", reportId: "mcr-" + "a".repeat(24),
                checks: { installedMatchesBuild: { result: "no", reason: "The hashes differ" }, buildMatchesSource: { result: "unknown", reason: "No receipt" }, testedHashMatches: { result: "unknown", reason: "" }, launchLoaded: { result: "unknown", reason: "" } },
                builtArtifacts: [artifact("runicclasses-0.2.0.jar", "911e10dc")], auxiliaryArtifacts: [], installedArtifacts: [artifact("runicclasses-0.2.0.jar", "1153c302")], strayModJars: [],
                choices: verdict === "selection_required" ? [{ modId: "one", loader: "forge", module: ":one", fileName: "one.jar" }, { modId: "two", loader: "forge", module: ":two", fileName: "two.jar" }] : [],
                logCorrelation: { status: "no_log", logPath: null, evidence: [] }, notes: [] }
            if (method === "mc.run" && params.name === "mc_resolve_resource") return {
                schema: 1, targetRoot: "/tmp/link-1", resourceId: params.args.resourceId, namespace: "runicclasses", domain: "data", normalizedPath: params.args.resourceId, semantics: "override", orderSource: "unknown", confidence: "unknown", winner: null, reportId: "mcr-" + "b".repeat(24),
                layers: [{ sourceKind: "mod_jar", sourceName: "core.jar", state: "active", orderIndex: 0, enabled: true, basis: "installed mod" }, { sourceKind: "data_pack", sourceName: "tweaks", state: "indeterminate", orderIndex: null, enabled: null }],
                mergedTagValues: null, programmaticHooks: [{ kind: "AddPackFindersEvent", file: "Packs.java", line: 12, snippet: "", relevant: true }], packFormatWarnings: ["tweaks was made for another version"], runtimeCheckHint: null, notes: [] }
            if (method === "mc.run") return { schema: 1, operation: params.name, verdict: "not_ready", confidence: "partial", summary: "One problem", targets: [], findings: [{ rule: "a.b", severity: "info", confidence: "verified", title: "Small thing", evidence: [] }, { rule: "a.c", severity: "error", confidence: "verified", title: "Big thing", evidence: [{ path: "a.jar", member: "b.json", line: 3 }], next: "Fix it" }], tables: [{ id: "t", title: "Rows", columns: ["a"], rows: [["1"]], total: 1 }], limitations: ["Something"], next: [], reportId: "mcr-" + "c".repeat(24), omissions: [{ field: "findings", returned: 2, total: 4 }] }
            return true
        }
        function rpc(method, params) {
            const id = nextId++
            calls = calls.concat([{ method: method, params: params }])
            const value = answer(method, params)
            if (hold && method === "mc.run") held = held.concat([{ id: id, value: value }])
            else Qt.callLater(() => result(id, value))
            return id
        }
    }

    Component { id: storageComponent; MC.MinecraftStorage { width: scene.width; endpoint: mockRpc } }
    Component {
        id: paneComponent
        MC.MinecraftPane {
            width: scene.width
            sessionId: "s1"
            appHost: mockApp
            rpcEndpoint: mockRpc
            cwdOverride: "/tmp/mock-mod"
        }
    }

    TestCase {
        name: "MinecraftPane"
        when: windowShown

        function init() {
            mockRpc.calls = []; mockRpc.hold = false; mockRpc.held = []; mockRpc.twoLinks = false; mockRpc.selected = "link-1"; mockRpc.verdict = "same_name_sha_mismatch"; mockRpc.attachProblem = false; mockRpc.revision = 1; mockRpc.building = false; mockRpc.asked = 0; mockRpc.questions = false; mockRpc.releaseProject = ({}); mockRpc.releaseSent = []
            mockRpc.policy = { remote: true, cloud: false }
            PAL.WorkbenchState.references = {}; PAL.WorkbenchState.minecraftAction = null
        }
        function ready() {
            const pane = createTemporaryObject(paneComponent, scene)
            tryVerify(() => pane.identity !== null && pane.links.length > 0 && pane.catalog.length > 0)
            return pane
        }
        function shownText(item) { return item ? item.text : "" }

        function test_parityIsLabelledByVerdictAndAttachedByReference() {
            const pane = ready(), parityBtn = findChild(pane, "mcCheckParityButton"), attach = findChild(pane, "mcAttachParityButton")
            verify(findChild(pane, "mcOfflineBanner").visible); verify(!attach.enabled)
            let inserted = ""
            const handler = (sid, text) => { inserted = text }
            PAL.WorkbenchState.insertIntoComposer.connect(handler)
            parityBtn.clicked()
            tryVerify(() => attach.enabled)
            verify(/Same file name, different contents/.test(shownText(findChild(pane, "mcParityVerdict")))); verify(!/[Vv]erified/.test(shownText(findChild(pane, "mcParityVerdict"))))
            compare(shownText(findChild(pane, "mcParityBlocker")), "The hashes differ")
            attach.clicked()
            tryVerify(() => PAL.WorkbenchState.referencesFor("s1").length === 1)
            compare(PAL.WorkbenchState.referencesFor("s1")[0].kind, "mc_evidence")
            compare(mockRpc.named("mc.evidence.attach")[0].params.reportId, "mcr-" + "a".repeat(24))
            compare(inserted, ""); PAL.WorkbenchState.insertIntoComposer.disconnect(handler)
            verify(/Added/.test(pane.statusMessage))
        }
        function test_refusedDestinationIsSaidAndAFullMessageIsNotAnnounced() {
            const pane = ready(); mockRpc.attachProblem = true
            findChild(pane, "mcCheckParityButton").clicked(); const attach = findChild(pane, "mcAttachParityButton"); tryVerify(() => attach.enabled)
            attach.clicked(); tryVerify(() => /refused now/.test(pane.errorMessage)); compare(pane.statusMessage, "")
            PAL.WorkbenchState.setReferences("s1", Array.from({ length: 8 }, (_, i) => ({ kind: "file", id: String(i) })))
            attach.clicked(); tryVerify(() => /up to 8/.test(pane.errorMessage)); compare(PAL.WorkbenchState.referencesFor("s1").length, 8); compare(pane.statusMessage, "")
        }
        function test_lateAndStaleAnswersCannotBeAttached() {
            const pane = ready(); mockRpc.hold = true
            pane.resourceText = "a:one"; pane.runResolveResource(); pane.resourceText = "a:two"; pane.runResolveResource()
            compare(mockRpc.held.length, 2); verify(mockRpc.named("mc.cancel").length >= 1)
            // The newer answer arrives first, then the older one.
            mockRpc.result(mockRpc.held[1].id, mockRpc.held[1].value); mockRpc.result(mockRpc.held[0].id, mockRpc.held[0].value)
            compare(pane.resourceResult.resourceId, "a:two"); const attach = findChild(pane, "mcAttachResourceButton"); verify(attach.enabled)
            // Another question, another domain or an unlinked target retires the answer.
            pane.resourceDomain = "assets"; verify(!attach.enabled); verify(findChild(pane, "mcResourceStale").visible)
            pane.resourceDomain = ""; verify(attach.enabled); pane.selectedLinkId = ""; verify(!attach.enabled)
            pane.selectedLinkId = "link-1"; pane.resourceText = "a:three"; pane.runResolveResource(); pane.resourceDomain = "data"
            mockRpc.result(mockRpc.held[2].id, mockRpc.held[2].value); compare(pane.resourceResult === null || pane.resourceResult.resourceId !== "a:three", true)
        }
        function test_aPolicyChangeRetiresTheAnswer() {
            const pane = ready(); findChild(pane, "mcCheckParityButton").clicked(); const attach = findChild(pane, "mcAttachParityButton"); tryVerify(() => attach.enabled)
            const picker = findChild(pane, "mcLinkSharing_0"); compare(picker.currentIndex, 1)
            picker.activated(0); tryVerify(() => mockRpc.named("mc.link.setPolicy").length === 1)
            compare(mockRpc.named("mc.link.setPolicy")[0].params.policy.remote, false); tryVerify(() => !attach.enabled)
        }
        function test_resourceShowsLayersHooksAndUnknownOrder() {
            const pane = ready(); findChild(pane, "mcResourceInput").text = "data/runicclasses/loot_tables/a.json"
            findChild(pane, "mcResolveResourceButton").clicked(); tryVerify(() => pane.resourceResult !== null)
            verify(/not established/.test(shownText(findChild(pane, "mcResourceSummary"))))
            verify(/core\.jar/.test(shownText(findChild(pane, "mcResourceLayers")))); verify(/indeterminate/.test(shownText(findChild(pane, "mcResourceLayers"))))
            verify(/AddPackFindersEvent/.test(shownText(findChild(pane, "mcResourceHooks")))); verify(/another version/.test(shownText(findChild(pane, "mcResourceWarnings"))))
        }
        function test_severalLinksAskForAChoiceAndSeveralModsToo() {
            mockRpc.twoLinks = true; mockRpc.selected = ""
            const pane = ready(); compare(pane.selectedLinkId, ""); verify(findChild(pane, "mcChooseLink").visible); verify(!findChild(pane, "mcCheckParityButton").enabled)
            findChild(pane, "mcLinkUse_1").clicked(); tryCompare(pane, "selectedLinkId", "link-2")
            mockRpc.verdict = "selection_required"; findChild(pane, "mcCheckParityButton").clicked(); tryVerify(() => !!findChild(pane, "mcModChoice_1"))
            findChild(pane, "mcModChoice_1").clicked(); const last = mockRpc.named("mc.run").slice(-1)[0].params.args; compare(last.modId, "two"); compare(last.module, ":two"); compare(last.linkId, "link-2")
        }
        function test_analysesComeFromTheCatalog() {
            const pane = ready(); compare(pane.checks.length, 2)
            findChild(pane, "mcArg_ids").text = "a, b"; findChild(pane, "mcRunCheckButton").clicked()
            const args = mockRpc.named("mc.run")[0].params; compare(args.name, "mc_example"); compare(args.args.mode, "quick"); compare(args.args.linkId, "link-1"); compare(JSON.stringify(args.args.ids), '["a","b"]')
            tryVerify(() => /Big thing/.test(shownText(findChild(pane, "mcFinding_0")))); verify(/not ready/.test(shownText(findChild(pane, "mcReportVerdict"))))
            const report = findChild(pane, "mcCheckReport"); report.loadMore("findings"); tryVerify(() => report.extra.findings?.items.length === 2)
            compare(mockRpc.named("mc.page")[0].params.offset, 2)
            findChild(pane, "mcArg_note").text = "changed"; verify(!findChild(pane, "mcAttachCheckButton").enabled)
        }
        function test_aBuildIsReviewedStartedStoppedAndProposed() {
            const pane = ready(), card = findChild(pane, "mcBuildCard"); verify(card.visible); compare(mockRpc.named("mc.build.list").length, 0, "nothing is read before the section is opened")
            card.expanded = true; tryVerify(() => card.tasks.length === 2 && card.runs.length === 1); verify(!card.tasks.some(task => task.path === ":runClient"))
            const field = findChild(pane, "mcBuildTasks"), start = findChild(pane, "mcBuildStart"), review = findChild(pane, "mcBuildReview"); verify(!start.enabled)
            field.text = ":bad"; review.clicked(); tryVerify(() => /Java 25/.test(card.problem)); verify(!start.enabled)
            field.text = ":build"; review.clicked(); tryVerify(() => start.enabled); verify(/gradle :build/.test(shownText(findChild(pane, "mcBuildPlan"))))
            // What was reviewed is what starts: another task or network access asks again.
            findChild(pane, "mcBuildNetwork").checked = true; verify(!start.enabled); findChild(pane, "mcBuildNetwork").checked = false; verify(start.enabled)
            start.clicked(); tryVerify(() => card.active.length === 1); compare(mockRpc.named("mc.build.start")[0].params.digest, "d-:buildfalse"); tryVerify(() => !!findChild(pane, "mcBuildStop_0"))
            findChild(pane, "mcBuildStop_0").clicked(); tryVerify(() => card.active.length === 0); compare(mockRpc.named("operations.cancel")[0].params.id, "op-1"); tryVerify(() => card.detail !== null); verify(findChild(pane, "mcBuildStale").visible)
            findChild(pane, "mcBuildPropose").clicked(); tryVerify(() => PAL.WorkbenchState.changeSetFor("s1") === "set-1"); compare(mockRpc.named("mc.build.propose")[0].params.what.kind, "generated")
            tryVerify(() => !!findChild(pane, "mcBuildInstall_0")); verify(!findChild(pane, "mcBuildInstall_1"), "only a writable folder that is not the project is offered")
            findChild(pane, "mcBuildInstall_0").clicked(); compare(mockRpc.named("mc.build.propose")[1].params.what.rootId, "r-pack")
        }
        function released() {
            const pane = ready(), card = findChild(pane, "mcReleaseCard"); verify(card.visible); compare(mockRpc.named("mc.release.state").length, 0, "nothing is read before the section is opened"); card.expanded = true; tryVerify(() => card.state !== null)
            findChild(pane, "mcReleaseFrom").text = "v1.0.0"; findChild(pane, "mcReleaseReview").clicked(); tryVerify(() => card.edition !== null); compare(mockRpc.named("mc.run").slice(-1)[0].params.args.from, "v1.0.0")
            tryCompare(findChild(pane, "mcReleaseNotes"), "text", "From the changelog"); return { pane: pane, card: card }
        }
        function test_releaseNotesStayWithTheirEditionAndAreNeverDropped() {
            const { pane, card } = released(), notes = findChild(pane, "mcReleaseNotes"), box = findChild(pane, "mcReleaseEdition"); verify(!card.notesEdited)
            findChild(pane, "mcReleaseUseDraft").clicked(); compare(notes.text, "From the changelog\n\nDraft of forge"); verify(card.notesEdited)
            box.activated(1); compare(card.module, ":neo"); verify(/unsaved notes were kept/.test(card.info)); compare(notes.text, "From the changelog\n\nDraft of forge")
            box.activated(0); findChild(pane, "mcReleaseSaveNotes").clicked(); tryVerify(() => !card.notesEdited); const saved = mockRpc.named("mc.release.saveNotes")[0].params; compare(saved.module, ":"); compare(saved.version, "1.1.0")
            box.activated(1); tryCompare(notes, "text", "Kept notes")
        }
        function test_projectsAreConfirmedAndKeysDoNotStayInTheField() {
            const { pane, card } = released(); findChild(pane, "mcReleaseSetupToggle").clicked(); const save = findChild(pane, "mcReleaseSaveProject"), setup = findChild(pane, "mcReleaseSetup"); verify(!save.enabled); compare(card.usable.length, 0)
            tryVerify(() => !!findChild(pane, "mcReleaseOffer_modrinth_0")); findChild(pane, "mcReleaseOffer_modrinth_0").clicked(); compare(findChild(pane, "mcReleaseProject_modrinth").text, "AbCdEf12"); compare(mockRpc.named("mc.release.setProject").length, 0)
            compare(setup.mods.length, 1); setup.edit("geckolib\nmodrinth", "8BmcQJ2H"); save.clicked(); tryVerify(() => card.usable.length === 1); const sent = mockRpc.named("mc.release.setProject")[0].params.project; compare(sent.modrinth, "AbCdEf12"); compare(sent.dependencies.geckolib.modrinth, "8BmcQJ2H")
            const key = findChild(pane, "mcReleaseKey_modrinth"); compare(key.echoMode, TextInput.Password); key.text = "secret"; findChild(pane, "mcReleaseSaveKey_modrinth").clicked(); compare(key.text, ""); compare(mockRpc.named("mc.release.saveKey")[0].params.key, "secret"); tryVerify(() => /saved/.test(setup.info))
        }
        function test_publishingNeedsConsentAndAReviewOfExactlyThis() {
            mockRpc.releaseProject = { modrinth: "AbCdEf12" }; const { pane, card } = released(), review = findChild(pane, "mcReleasePreview"), publish = findChild(pane, "mcReleasePublish"), consent = findChild(pane, "mcReleaseConsent"), draft = findChild(pane, "mcReleaseDraft"), read = findChild(pane, "mcReleaseFetch")
            tryVerify(() => /AbCdEf12/.test(shownText(findChild(pane, "mcReleaseDisclosure")))); verify(!review.enabled); verify(!read.enabled); verify(draft.checked); consent.checked = true; verify(review.enabled)
            read.clicked(); tryVerify(() => /modrinth: 2 versions/.test(card.info) && /No key for CurseForge/.test(card.info)); tryVerify(() => review.enabled)
            review.clicked(); tryVerify(() => publish.enabled); verify(/project AbCdEf12/.test(shownText(findChild(pane, "mcReleasePlan")))); compare(mockRpc.named("mc.release.preview")[0].params.request.from, "v1.0.0")
            draft.checked = false; verify(!publish.enabled); verify(findChild(pane, "mcReleasePlanStale").visible); draft.checked = true; verify(publish.enabled)
            findChild(pane, "mcReleaseNotes").text = "Other words"; verify(!publish.enabled); review.clicked(); tryVerify(() => publish.enabled); compare(mockRpc.named("mc.release.saveNotes")[0].params.text, "Other words")
            publish.clicked(); verify(!publish.enabled); tryVerify(() => card.sending && !!findChild(pane, "mcReleaseStop_0")); compare(mockRpc.named("mc.release.publish")[0].params.digest, "rd-true"); verify(!findChild(pane, "mcReleaseCheck_0").visible)
            // The answer was lost: it stays open until somebody looks, and is not sent again.
            mockRpc.releaseSent = [Object.assign({}, mockRpc.releaseSent[0], { active: false })]; tryVerify(() => !card.sending, 4000); const check = findChild(pane, "mcReleaseCheck_0"); verify(check.visible); check.clicked(); tryVerify(() => /^Published/.test(shownText(findChild(pane, "mcReleaseSent_0")))); compare(mockRpc.named("mc.release.publish").length, 1)
        }
        function test_aRefusedReleaseSaysWhy() {
            mockRpc.releaseProject = { modrinth: "AbCdEf12" }; const { pane, card } = released(); findChild(pane, "mcReleaseConsent").checked = true; findChild(pane, "mcReleasePreview").clicked(); const publish = findChild(pane, "mcReleasePublish"); tryVerify(() => publish.enabled); publish.clicked(); tryVerify(() => card.watching === "rel-1")
            mockRpc.releaseSent = []; tryVerify(() => /Nothing was published/.test(card.problem), 4000)
        }
        function test_aFindingCanBeMarkedAsIntendedAndReportedAgain() {
            const pane = ready(); findChild(pane, "mcRunCheckButton").clicked(); const report = findChild(pane, "mcCheckReport"); tryVerify(() => report.report !== null)
            report.report = { schema: 1, reportId: "mcr-1", operation: "mc_example", verdict: "review", confidence: "verified", summary: "s", findings: [{ rule: "a", severity: "warning", confidence: "verified", title: "On purpose", fingerprint: "f1", evidence: [] }], omissions: [], tables: [] }
            compare(report.ranked.length, 1); report.mark(report.findings[0], true); tryVerify(() => report.findings.length === 0); compare(report.intended.length, 1)
            compare(mockRpc.named("mc.pin")[0].params.fingerprint, "f1"); verify(findChild(pane, "mcIntendedList").visible); findChild(pane, "mcIntendedList").clicked(); tryVerify(() => !!findChild(pane, "mcUnmark_0"))
            findChild(pane, "mcUnmark_0").clicked(); tryVerify(() => report.findings.length === 1)
        }
        function test_paletteActionsMoveTheKeyboardOnce_data() { return [{ tag: "parity", action: "parity", target: "mcCheckParityButton" }, { tag: "resource", action: "resource", target: "mcResourceInput" }, { tag: "link", action: "link", target: "mcLinkAddButton" }] }
        function test_paletteActionsMoveTheKeyboardOnce(data) {
            // The request comes before the pane exists, as it does the first time.
            PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: data.action }
            const pane = ready(); compare(PAL.WorkbenchState.minecraftAction, null); compare(mockRpc.named("mc.run").length, 0)
            tryVerify(() => findChild(pane, data.target).activeFocus); compare(pane.statusMessage, "")
            PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: data.action }
            tryVerify(() => PAL.WorkbenchState.minecraftAction === null); tryVerify(() => findChild(pane, data.target).activeFocus); compare(mockRpc.named("mc.run").length, 0)
        }
        function test_aQuestionFromThePaletteWaitsForTheList() {
            mockRpc.questions = true; PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: "mc_example" }
            const pane = ready(); tryVerify(() => pane.check.name === "mc_example"); tryVerify(() => findChild(pane, "mcRunCheckButton").activeFocus); compare(mockRpc.named("mc.run").length, 0, "nothing runs from the palette")
            PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: "mc_ask_installed" }; tryVerify(() => pane.check.name === "mc_ask_installed"); tryVerify(() => findChild(pane, "mcArg_modId").activeFocus)
            PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: "mc_unknown" }; tryVerify(() => /not available/.test(pane.errorMessage))
            PAL.WorkbenchState.minecraftAction = { sessionId: "s1", action: "build" }; tryVerify(() => findChild(pane, "mcBuildCard").expanded)
        }
        function answered() {
            mockRpc.questions = true; const pane = ready(); tryVerify(() => pane.check?.name === "mc_ask_installed"); findChild(pane, "mcArg_modId").text = "example"; findChild(pane, "mcRunCheckButton").clicked()
            const report = findChild(pane, "mcCheckReport"); tryVerify(() => report.report !== null); return { pane: pane, report: report }
        }
        function test_theContextIsShownAndAnAnswerIsComparedWithTheOneBefore() {
            mockRpc.questions = true; const cold = ready(); verify(/Runic Classes  ·  Mock Pack  ·  not read yet/.test(shownText(findChild(cold, "mcContext"))), shownText(findChild(cold, "mcContext")))
            const { pane } = answered(); verify(/Runic Classes  ·  Mock Pack  ·  read at/.test(shownText(findChild(pane, "mcCheckContext")))); verify(!findChild(pane, "mcCheckChanges").visible)
            findChild(pane, "mcRescanCheck").clicked(); tryVerify(() => mockRpc.named("mc.run").length === 2); compare(mockRpc.named("mc.run")[0].params.fresh, false); compare(mockRpc.named("mc.run")[1].params.fresh, true)
            const changes = findChild(pane, "mcCheckChanges"); tryVerify(() => changes.compared); verify(/1 new, 1 gone, 1 changed/.test(shownText(findChild(changes, "mcChangesSummary"))), shownText(findChild(changes, "mcChangesSummary")))
            findChild(changes, "mcCompareButton").clicked(); const list = shownText(findChild(changes, "mcChangesList")); verify(/~ no → installed and loaded/.test(list)); verify(/\+ Finding f3/.test(list)); verify(/− Finding f1/.test(list))
            findChild(pane, "mcArg_modId").text = "other"; findChild(pane, "mcRunCheckButton").clicked(); tryVerify(() => mockRpc.named("mc.run").length === 3); tryVerify(() => !changes.compared, 2000, "another question is not compared")
        }
        function test_sourcesAndStepsOpenInPlace() {
            const { pane, report } = answered(), row = findChild(report, "mcFinding_0").parent.parent; row.open = true
            tryVerify(() => !!findChild(report, "mcOpenSource")); findChild(report, "mcOpenSource").clicked(); tryVerify(() => /▶3  three/.test(shownText(findChild(report, "mcSourceLines"))), 2000)
            const asked = mockRpc.named("mc.source")[0].params; compare(asked.reportId, "mcr-0"); compare(asked.line, 3); compare(asked.target, "Mock Pack")
            findChild(report, "mcOpenFile").clicked(); compare(mockRpc.named("action.run")[0].params.args.path, "/tmp/link-1/a.json"); findChild(report, "mcOpenFolder").clicked(); compare(mockRpc.named("action.run")[1].params.args.path, "/tmp/link-1")
            findChild(report, "mcStep_0").clicked(); tryVerify(() => !!findChild(report, "mcStepReport")); const step = findChild(report, "mcStepReport"); compare(step.report.reportId, "mcr-step"); verify(/installed matches build: yes — Equal hashes/.test(shownText(findChild(step, "mcPlain"))), "plain: " + shownText(findChild(step, "mcPlain")) + "|" + JSON.stringify(step.report))
            verify(Qt.colorEqual(report.verdictInk("installed_and_loaded"), PAL.Theme.success)); verify(Qt.colorEqual(report.verdictInk("not_ready"), PAL.Theme.danger)); verify(Qt.colorEqual(report.verdictInk("no"), PAL.Theme.danger)); verify(Qt.colorEqual(report.verdictInk("not_built"), PAL.Theme.amber))
        }
        function test_aRunThatEndedIsShownFromItsLink() {
            mockRpc.twoLinks = true; const pane = ready(), box = findChild(pane, "mcLinkCheckRuns_1"); verify(!box.checked); compare(findChild(pane, "mcLinkRun_1").visible, false)
            box.toggle(); box.clicked(); tryVerify(() => mockRpc.named("mc.link.checkRuns").length === 1); compare(JSON.stringify(mockRpc.named("mc.link.checkRuns")[0].params), '{"id":"link-2","on":true}')
            const settings = mockApp.state.settings, run = { linkId: "link-2", label: "Second Pack", cwd: "/tmp/mock-mod", state: "running", reason: "", last: null }
            mockApp.state = { settings: settings, minecraftRuns: [run] }; tryVerify(() => box.checked); verify(/game is running/.test(findChild(pane, "mcLinkRun_1").text)); compare(findChild(pane, "mcLinkShowRun_1").visible, false)
            mockApp.state = { settings: settings, minecraftRuns: [Object.assign({}, run, { state: "waiting", last: { reportId: "mcr-run", verdict: "failed", summary: "guards is missing", at: "2026-12-24T10:00:00Z", problem: "" } })] }
            verify(/guards is missing/.test(findChild(pane, "mcLinkRun_1").text)); findChild(pane, "mcLinkShowRun_1").clicked()
            const report = findChild(pane, "mcCheckReport"); tryVerify(() => report.visible && report.report && report.report.reportId === "mcr-run"); compare(pane.checkName, "mc_triage_run"); compare(pane.selectedLinkId, "link-2"); compare(mockRpc.named("mc.run").length, 0)
            wait(50); verify(!findChild(pane, "mcCheckStale").visible); verify(findChild(pane, "mcAttachCheckButton").enabled); compare(mockRpc.named("mc.evidence.attach").length, 0)
            mockApp.state = { settings: settings }
        }
        function test_storageIsSaidAndTheIndexCanBeEmptied() {
            const storage = createTemporaryObject(storageComponent, scene), text = findChild(storage, "mcStorageText"), button = findChild(storage, "mcStorageClear")
            tryVerify(() => text.visible); verify(/424 JAR files and uses 5 MB/.test(text.text), text.text); verify(/2, using 1.5 GB/.test(text.text), text.text); button.clicked()
            tryVerify(() => /remembers 0 JAR files and uses 4 KB/.test(text.text)); verify(!button.enabled); storage.active = false; verify(!text.visible); mockRpc.cleared = false
        }
        function test_onlyChosenFindingsAreAttached() {
            const { pane, report } = answered(), attach = findChild(pane, "mcAttachCheckButton"); report.choose(report.findings[1], true); verify(/1 chosen/.test(attach.text)); attach.clicked()
            tryVerify(() => mockRpc.named("mc.evidence.attach").length === 1); compare(JSON.stringify(mockRpc.named("mc.evidence.attach")[0].params.findings), '["f2"]')
            tryVerify(() => !pane.attaching); report.choose(report.findings[1], false); attach.clicked(); tryVerify(() => mockRpc.named("mc.evidence.attach").length === 2); compare(mockRpc.named("mc.evidence.attach")[1].params.findings, undefined)
        }
        function test_linkDialogUsesTheBrokersDefault() {
            const pane = ready(), button = findChild(pane, "mcLinkAddButton"); button.forceActiveFocus(); keyClick(Qt.Key_Space)
            const dlg = findChild(pane, "mcLinkDialog"); tryCompare(dlg, "opened", true); tryVerify(() => dlg.policy.cloud === true)
            compare(mockRpc.named("mc.link.defaults")[0].params.sessionId, "s1")
            const field = findChild(dlg.contentItem, "mcLinkPathField"); tryVerify(() => field.activeFocus); field.text = "/tmp/pack"
            const picker = findChild(dlg.contentItem, "mcLinkSharingPicker"); picker.activated(0)
            findChild(dlg.contentItem, "mcLinkConfirm").clicked(); tryVerify(() => mockRpc.named("mc.link.add").length === 1)
            compare(JSON.stringify(mockRpc.named("mc.link.add")[0].params.policy), '{"remote":false,"cloud":false}')
            tryVerify(() => button.activeFocus)
            keyClick(Qt.Key_Space); tryCompare(dlg, "opened", true); keyClick(Qt.Key_Escape); tryCompare(dlg, "opened", false); tryVerify(() => button.activeFocus)
        }

        function test_zprofile_sends_only_what_was_edited_and_keeps_edits_after_a_conflict() {
            const pane = ready(), card = findChild(pane, "mcProfileCard"); verify(card)
            compare(mockRpc.named("mc.profile.get").length, 0, "nothing is read before the section is opened")
            card.expanded = true
            tryVerify(() => !!card.state)
            const save = findChild(pane, "mcProfileSave"), version = findChild(pane, "mcProfile_defaultMcVersion")
            verify(!save.enabled)
            version.text = "1.21.1"; version.textEdited(); card.edit("label", "")
            verify(save.enabled)
            mockRpc.profileRevision = "r2"
            save.clicked()
            tryVerify(() => card.problem.length > 0)
            compare(card.edits.defaultMcVersion, "1.21.1")
            mockRpc.profileRevision = "r1"; save.clicked()
            tryVerify(() => !card.dirty && !card.busy)
            const sent = mockRpc.named("mc.profile.patch").pop().params
            compare(JSON.stringify(sent), JSON.stringify({ set: { defaultMcVersion: "1.21.1" }, clear: ["label"], expectedRevision: "r1" }))
            compare(card.state.profile.conventions[0], "kept")
            mockRpc.profileState = { profile: null, unreadable: true, previousAvailable: false, warning: "It is damaged" }; card.load()
            tryVerify(() => !!card.state?.unreadable)
            verify(save.enabled); compare(card.recovery, "replace")
            verify(findChild(pane, "mcProfileWarning").visible)
        }
    }
}
