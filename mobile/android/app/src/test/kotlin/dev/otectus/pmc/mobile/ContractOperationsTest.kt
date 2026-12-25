package dev.otectus.pmc.mobile

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Every desktop operation the app names has to exist in the frozen contract; a control for anything else can only fail. */
class ContractOperationsTest {
    private val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "protocol/mobile/v1/CONTRACT.json").isFile }
    private val called = Regex("""(?:read|mutate|request|prepareAction|supports|signed|signedReview|submit)\(\s*(?:activity,\s*repository,\s*)?"([a-z][A-Za-z]*(?:\.[A-Za-z0-9]+)+)"""")

    @Test fun everyOperationTheAppUsesIsInTheContract() {
        val operations = ((Json.parseToJsonElement(File(root, "protocol/mobile/v1/CONTRACT.json").readText()) as JsonObject)["operations"] as JsonObject).keys
        val sources = listOf("app/src/main", "core/data/src/main").flatMap { File(root, "mobile/android/$it").walkTopDown().filter { file -> file.extension == "kt" } }
        val used = sources.flatMap { file -> called.findAll(file.readText()).map { it.groupValues[1] to file.name } }
        assertTrue("the scan found the app's calls", used.size > 100)
        assertEquals(emptyList<Pair<String, String>>(), used.filter { it.first !in operations }.distinct())
    }
}
