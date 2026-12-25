package dev.otectus.pmc.mobile.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MinecraftModelsTest {
    @Test
    fun decodesTargetIdentityAndParityReport() {
        val identity = WireCodec.json.decodeFromString(
            TargetIdentity.serializer(),
            """{"schema":1,"rootPath":"/mods/runic","kind":"mod_repo","loader":"neoforge","loaderVersion":"21.1.120","mcVersion":"1.21.1","modId":"runic","modIds":["runic"],"displayName":"Runic","version":"1.2.3","packFormat":null,"javaVersion":21,"subprojects":[],"markers":["neoforge.mods.toml"],"confidence":"verified","notes":[]}"""
        )
        assertEquals("mod_repo", identity.kind)
        assertEquals("neoforge", identity.loader)
        assertEquals(21, identity.javaVersion)
        assertEquals("runic", identity.modId)

        val report = WireCodec.json.decodeFromString(
            ParityReport.serializer(),
            """{"schema":1,"checkedAt":1700000000000,"modRoot":"/mods/runic","packRoot":"/packs/rc","modId":"runic","gitBranch":"main","gitDirty":false,"gitDirtyFiles":[],"verdict":"same_name_sha_mismatch","summary":"Installed JAR SHA differs","builtArtifacts":[{"path":"/mods/runic/build/libs/runic-1.2.3.jar","fileName":"runic-1.2.3.jar","size":1024,"mtimeMs":1.0,"sha256":"aaaa","modIds":["runic"],"version":"1.2.3","loader":"neoforge","staleSidecar":true}],"auxiliaryArtifacts":[],"installedArtifacts":[],"strayModJars":[],"logCorrelation":{"status":"log_older_than_mods_dir","logPath":"/packs/rc/logs/latest.log","logMtimeMs":1.0,"modsDirMtimeMs":2.0,"evidence":[]},"notes":[]}"""
        )
        assertEquals("same_name_sha_mismatch", report.verdict)
        assertEquals(true, report.builtArtifacts.first().staleSidecar)
        assertEquals("log_older_than_mods_dir", report.logCorrelation.status)
    }

    /** Desktops before 0.2 sent the pinned device and inode; the phone never needed them. */
    @Test
    fun decodesLinksFromOlderAndNewerDesktops() {
        val old = WireCodec.json.decodeFromString(LinkGrant.serializer(), """{"id":"l1","sourceCwd":"/m","targetPath":"/packs/rc","dev":66306,"ino":123456789012345678,"policy":{"remote":false,"cloud":true},"targetKind":"modpack_instance","status":"available"}""")
        assertEquals("rc", old.name)
        assertEquals(LinkSharing.HOSTED, LinkSharing.of(old.policy))
        val new = WireCodec.json.decodeFromString(LinkGrant.serializer(), """{"id":"l2","sourceCwd":"/m","targetPath":"rc","dev":"0","ino":"0","policy":{"remote":true,"cloud":false},"revision":4,"selected":true,"label":"Test pack"}""")
        assertEquals("Test pack", new.name); assertTrue(new.selected); assertEquals(4L, new.revision)
        assertEquals(LinkSharing.SERVER, LinkSharing.of(new.policy))
        assertEquals(LinkSharing.LOCAL, LinkSharing.of(DestinationPolicy()))
    }

    @Test
    fun analysisReportsRankWhatBlocksFirstAndKeepWhatWasLeftOut() {
        val report = WireCodec.json.decodeFromString(AnalysisReport.serializer(), """{"schema":1,"operation":"mc_x","checkedAt":1,"targets":[],"verdict":"problems_found","confidence":"partial","summary":"Two","findings":[
            {"rule":"a","severity":"info","confidence":"possible","title":"Later","evidence":[]},
            {"rule":"b","severity":"error","confidence":"proven","title":"First","detail":"why","evidence":[{"target":"pack","path":"mods/a.jar","member":"META-INF/mods.toml","line":3}],"next":"do this"}],
            "tables":[{"id":"t","title":"T","columns":["a"],"rows":[["1"]],"total":9}],"limitations":["x"],"next":[],"coverage":{},"data":null,"reportId":"mcr-1","omissions":[{"field":"findings","returned":2,"total":5}]}""")
        assertEquals("First", report.ranked.first().title)
        assertEquals("pack › mods/a.jar!/META-INF/mods.toml:3", report.ranked.first().evidence.single().place)
        assertEquals(5, report.omissions.single().total)
        assertEquals(emptyList<ReportStep>(), report.steps)
    }

    @Test fun anAnswerNamesItsTargetsAndSteps() {
        val report = WireCodec.json.decodeFromString(AnalysisReport.serializer(), """{"schema":1,"operation":"mc_ask_installed","checkedAt":7,"targets":[{"role":"mod","label":"my mod"}],"verdict":"no","summary":"s","findings":[],"data":{"positive":false,"steps":[{"tool":"mc_check_parity","title":"Compare","verdict":"not_installed","summary":"Nothing installed","reportId":"mcr-2"},"shortened"]}}""")
        assertEquals("my mod", report.targets.single().label)
        assertEquals(7L, report.checkedAt)
        assertEquals(ReportStep("Compare", "not_installed", "Nothing installed", "mcr-2"), report.steps.single())
    }
}
