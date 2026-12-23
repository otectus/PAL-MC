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
        signal result(int id, var value)

        function rpc(method, params) {
            const id = nextId++
            calls = calls.concat([{ method: method, params: params }])
            Qt.callLater(() => {
                if (method === "mc.detect") {
                    result(id, {
                        schema: 1,
                        rootPath: params.path,
                        kind: "mod_repo",
                        loader: "forge",
                        loaderVersion: "47.3.0",
                        mcVersion: "1.20.1",
                        modId: "runicclasses",
                        modIds: ["runicclasses"],
                        displayName: "Runic Classes",
                        version: "0.2.0",
                        packFormat: 15,
                        javaVersion: 17,
                        subprojects: [],
                        markers: ["META-INF/mods.toml", "build.gradle"],
                        confidence: "verified",
                        notes: []
                    })
                } else if (method === "mc.link.list") {
                    result(id, [{
                        id: "link-1",
                        sourceCwd: "/tmp/mock-mod",
                        targetPath: "/tmp/mock-pack",
                        dev: 1,
                        ino: 2,
                        access: "read_only",
                        policy: { remote: false, cloud: false },
                        targetKind: "modpack_instance",
                        label: "Mock Pack",
                        created: 1,
                        updated: 1,
                        status: "available"
                    }])
                } else if (method === "mc.parity") {
                    result(id, {
                        schema: 1,
                        checkedAt: 1,
                        modRoot: "/tmp/mock-mod",
                        packRoot: "/tmp/mock-pack",
                        modId: "runicclasses",
                        gitBranch: "main",
                        gitDirty: false,
                        gitDirtyFiles: [],
                        verdict: "same_name_sha_mismatch",
                        summary: "SHA-256 differs for runicclasses-0.2.0.jar",
                        builtArtifacts: [{ path: "/tmp/mock-mod/build/libs/runicclasses-0.2.0.jar", fileName: "runicclasses-0.2.0.jar", size: 100, mtimeMs: 1, sha256: "911e10dc" + "0".repeat(56), modIds: ["runicclasses"], version: "0.2.0", loader: "forge" }],
                        auxiliaryArtifacts: [],
                        installedArtifacts: [{ path: "/tmp/mock-pack/mods/runicclasses-0.2.0.jar", fileName: "runicclasses-0.2.0.jar", size: 100, mtimeMs: 1, sha256: "1153c302" + "0".repeat(56), modIds: ["runicclasses"], version: "0.2.0", loader: "forge" }],
                        strayModJars: [],
                        logCorrelation: { status: "no_log", logPath: null, logMtimeMs: null, modsDirMtimeMs: null, evidence: [] },
                        notes: []
                    })
                } else if (method === "mc.resolveResource") {
                    result(id, {
                        schema: 1,
                        checkedAt: 1,
                        targetRoot: "/tmp/mock-pack",
                        resourceId: params.resourceId,
                        namespace: "runicclasses",
                        domain: "data",
                        normalizedPath: "data/runicclasses/loot_tables/bags/druid.json",
                        isTag: false,
                        semantics: "override",
                        orderSource: "pack_default",
                        confidence: "partial_static",
                        winner: { sourceKind: "builtin_pack", sourceName: "lutum", sourcePath: "/tmp/mock-pack/mods/core.jar!/builtin_packs/lutum", entryPath: "data/runicclasses/loot_tables/bags/druid.json", orderIndex: 1, enabled: true, sha256: "a".repeat(64), size: 10, packFormat: 15 },
                        layers: [],
                        mergedTagValues: null,
                        programmaticHooks: [],
                        packFormatWarnings: [],
                        runtimeCheckHint: "Confirm via /reload",
                        notes: []
                    })
                } else {
                    result(id, {})
                }
            })
            return id
        }
    }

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

    Component {
        id: dialogComponent
        MC.MinecraftLinkDialog {
            appHost: mockApp
        }
    }

    TestCase {
        name: "MinecraftPane"
        when: windowShown

        function test_offlineInspectionParityResourceAndComposerFence() {
            const pane = createTemporaryObject(paneComponent, scene)
            verify(pane)

            // Wait for mc.detect + mc.link.list mock replies
            tryVerify(() => pane.identity !== null && pane.identity.modId === "runicclasses")
            tryCompare(pane.links, "length", 1)

            // Verify offline banner present without any AI model configured (T-09)
            const banner = findChild(pane, "mcOfflineBanner")
            verify(banner && banner.visible)

            // Trigger SHA-256 parity check
            const parityBtn = findChild(pane, "mcCheckParityButton")
            verify(parityBtn && parityBtn.enabled)
            parityBtn.clicked()
            tryVerify(() => pane.parityReport !== null && pane.parityReport.verdict === "same_name_sha_mismatch")

            // Attach fenced evidence to composer
            let inserted = ""
            const handler = (sid, text) => { inserted = text }
            PAL.WorkbenchState.insertIntoComposer.connect(handler)
            const attachBtn = findChild(pane, "mcAttachParityButton")
            verify(attachBtn && attachBtn.enabled)
            attachBtn.clicked()
            PAL.WorkbenchState.insertIntoComposer.disconnect(handler)
            verify(inserted.indexOf("<pal_mc_evidence>") >= 0)
            verify(inserted.indexOf("</pal_mc_evidence>") > inserted.indexOf("<pal_mc_evidence>"))

            // Resolve a resource identifier
            const resInput = findChild(pane, "mcResourceInput")
            const resBtn = findChild(pane, "mcResolveResourceButton")
            verify(resInput && resBtn)
            resInput.text = "data/runicclasses/loot_tables/bags/druid.json"
            resBtn.clicked()
            tryVerify(() => pane.resourceResult !== null && pane.resourceResult.winner.sourceName === "lutum")
        }

        function test_linkDialogProviderTrustDefaults() {
            const dlg = createTemporaryObject(dialogComponent, scene)
            verify(dlg)

            // Hosted Codex session defaults allowCloud = true (Decision #3)
            dlg.openWithDefaults("codex", "gpt-5")
            tryCompare(dlg, "opened", true)
            const cloudBox = findChild(dlg, "mcLinkAllowCloud")
            verify(cloudBox)
            compare(cloudBox.checked, true)
            dlg.close()

            // Local Ollama session defaults allowCloud = false (localOnly)
            dlg.openWithDefaults("ollama", "qwen3:8b")
            tryCompare(dlg, "opened", true)
            compare(cloudBox.checked, false)
            dlg.close()
        }
    }
}
